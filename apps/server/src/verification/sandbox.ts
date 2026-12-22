import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_VERIFICATION_ARTIFACT_GLOBS,
  DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS,
  DEFAULT_VERIFICATION_NETWORK_MODE,
  MAX_ARTIFACTS_PER_SOURCE,
  MAX_SOURCE_TOTAL_ARTIFACT_BYTES,
  MAX_VERIFICATION_COMMAND_TIMEOUT_MS,
  type MediaArtifact,
  type MediaSourceRef,
  sha256Hex,
  type TrustLevel,
  type VerificationCommandSpec,
  type VerificationNetworkMode,
  type VerificationSandboxMode,
} from "@anyprojects/contracts";
import { spawnWithShim } from "@anyprojects/mcp-bridge";
import { ulid } from "ulid";
import { createIsolatedGitEnv } from "../git/checkpoint.js";
import { execGit, gitExecutable } from "../git/git-command.js";
import type { MediaCasStore } from "../media/cas-store.js";
import {
  hashVerifiedFileForManifest,
  traverseDirectoryNoSymlinks,
} from "../media/verified-open.js";
import { resolveHostCommand, childEnv as safeChildEnv } from "../runtime/windows-tools.js";
import { SECRET_PATH_DENIAL } from "../security/secret-paths.js";
import {
  BWRAP_PATH,
  buildLinuxBwrapArgs,
  DOCKER_SOCKET_HOME_REL_PATHS,
  probeLinuxBwrap,
  SENSITIVE_HOME_REL_PATHS,
} from "./linux-bwrap.js";
import { normalizePosixRepoPath } from "./test-delta.js";

const execFileAsync = promisify(execFile);

const MACOS_SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LOG_DIGEST_TAIL_BYTES = 16 * 1024;
const MAX_CAPTURE_LOG_BYTES = 1024 * 1024;

const SECRET_ENV_PREFIXES = [
  "ANYPROJECTS_",
  "ANTHROPIC_",
  "OPENAI_",
  "GEMINI_",
  "GOOGLE_",
  "XAI_",
  "GH_",
  "GITHUB_",
  "SLACK_",
  "AWS_",
  "AZURE_",
  "GCP_",
] as const;

const SECRET_ENV_EXACT = new Set([
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "PNPM_TOKEN",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
]);

const SECRET_ENV_PATTERN = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL)/i;

export class SandboxConfigurationError extends Error {
  readonly errorKind: string;

  constructor(errorKind: string, message: string) {
    super(message);
    this.name = "SandboxConfigurationError";
    this.errorKind = errorKind;
  }
}

export function isPathInside(candidatePath: string, parentDir: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function escapeSbplString(value: string): string {
  if (/[\0\r\n]/.test(value)) {
    throw new SandboxConfigurationError(
      "sandbox_setup_error",
      `Invalid control character in SBPL path: ${JSON.stringify(value)}`,
    );
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function resolveRealpathOrAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) {
      return abs;
    }
    const base = abs.slice(parent.length).replace(/^\/+/, "");
    return join(resolveRealpathOrAncestor(parent), base);
  }
}

export function assertVerificationRootOutsideDataDir(
  dataDir: string,
  verifyRoot: string,
): {
  readonly realDataDir: string;
  readonly realVerifyRoot: string;
} {
  const realDataDir = resolveRealpathOrAncestor(dataDir);
  const realVerifyRoot = resolveRealpathOrAncestor(verifyRoot);
  if (isPathInside(realVerifyRoot, realDataDir)) {
    throw new SandboxConfigurationError(
      "sandbox_setup_error",
      `verifyRoot (${realVerifyRoot}) must be physically outside dataDir (${realDataDir})`,
    );
  }
  return { realDataDir, realVerifyRoot };
}

export function isOsSandboxAvailable(override?: boolean): boolean {
  if (override !== undefined) {
    return override;
  }
  return process.platform === "darwin" && existsSync(MACOS_SANDBOX_EXEC_PATH);
}

export type SandboxBackend = "macos-seatbelt" | "linux-bwrap" | "unsandboxed";

export async function resolveSandboxBackend(
  override?: boolean,
  platform: NodeJS.Platform = process.platform,
  probe = probeLinuxBwrap,
): Promise<SandboxBackend> {
  if (platform === "linux" && (override ?? (await probe()))) return "linux-bwrap";
  if (platform === "darwin" && (override ?? existsSync(MACOS_SANDBOX_EXEC_PATH)))
    return "macos-seatbelt";
  return "unsandboxed";
}

// 既存 DB の二値の sandbox_mode と、承認時に永続化する reason の組で実装を固定する。
export function sandboxApprovalReason(backend: SandboxBackend, reasons: readonly string[]): string {
  return backend === "unsandboxed" || reasons.length === 0
    ? reasons.join(",")
    : [...reasons, backend].join(",");
}

export function sandboxFingerprint(
  backend: SandboxBackend,
  commands: readonly VerificationCommandSpec[],
): string {
  return sha256Hex(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      backend,
      modes: commands.map((c) => c.networkMode ?? DEFAULT_VERIFICATION_NETWORK_MODE),
    }),
  );
}

export function isSecretEnvKey(key: string): boolean {
  if (SECRET_ENV_EXACT.has(key)) {
    return true;
  }
  for (const prefix of SECRET_ENV_PREFIXES) {
    if (key.startsWith(prefix)) {
      return true;
    }
  }
  return SECRET_ENV_PATTERN.test(key);
}

function resolvePlaywrightBrowsersPath(hostEnv: NodeJS.ProcessEnv): string | null {
  const explicit = hostEnv["PLAYWRIGHT_BROWSERS_PATH"]?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const hostHome = hostEnv["HOME"]?.trim() || homedir();
  const candidates = [
    join(hostHome, "Library", "Caches", "ms-playwright"),
    join(hostHome, ".cache", "ms-playwright"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function buildSanitizedSandboxEnv(options: {
  readonly homeDir: string;
  readonly tmpDir: string;
  readonly envAllowlist?: readonly string[];
  readonly hostEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const hostEnv = options.hostEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};

  for (const baseKey of ["PATH", "LANG", "LC_ALL"] as const) {
    const val = baseKey === "PATH" ? (hostEnv.PATH ?? hostEnv.Path) : hostEnv[baseKey];
    if (typeof val === "string") {
      env[baseKey] = val;
    }
  }

  if (process.platform === "win32") {
    for (const key of [
      "SystemRoot",
      "WINDIR",
      "ComSpec",
      "PATHEXT",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
    ]) {
      const actual = Object.keys(hostEnv).find((name) => name.toLowerCase() === key.toLowerCase());
      const value = actual && hostEnv[actual];
      if (value !== undefined) env[key] = value;
    }
  }
  for (const key of options.envAllowlist ?? []) {
    if (!key || isSecretEnvKey(key)) {
      continue;
    }
    const val = hostEnv[key];
    if (typeof val === "string") {
      env[key] = val;
    }
  }

  const playwrightBrowsersPath = resolvePlaywrightBrowsersPath(hostEnv);
  if (playwrightBrowsersPath !== null) {
    env.PLAYWRIGHT_BROWSERS_PATH = playwrightBrowsersPath;
  }

  env.HOME = options.homeDir;
  env.TMPDIR = options.tmpDir;
  env.TMP = options.tmpDir;
  env.TEMP = options.tmpDir;
  return safeChildEnv(env);
}

const DOCKER_SOCKET_ABS_PATHS = ["/var/run/docker.sock", "/private/var/run/docker.sock"] as const;

export interface BuildMacOsSbplOptions {
  readonly realDataDir: string;
  readonly realSandboxDir: string;
  readonly networkMode: VerificationNetworkMode;
  readonly daemonPorts?: readonly number[];
  readonly blockedSocketPaths?: readonly string[];
  readonly realHomeDir?: string;
}

export function buildMacOsSbplProfile(options: BuildMacOsSbplOptions): string {
  const realDataDir = resolveRealpathOrAncestor(options.realDataDir);
  const realSandboxDir = resolveRealpathOrAncestor(options.realSandboxDir);
  const realHomeDir = resolveRealpathOrAncestor(options.realHomeDir ?? homedir());

  if (isPathInside(realSandboxDir, realDataDir)) {
    throw new SandboxConfigurationError(
      "sandbox_setup_error",
      `sandboxDir (${realSandboxDir}) must not be inside dataDir (${realDataDir})`,
    );
  }

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    `  (subpath "${escapeSbplString(realSandboxDir)}")`,
    '  (literal "/dev/null")',
    '  (literal "/dev/zero")',
    '  (literal "/dev/dtracehelper"))',
    "(deny file-read* file-write*",
    `  (subpath "${escapeSbplString(realDataDir)}")`,
    ...SENSITIVE_HOME_REL_PATHS.map(
      (rel) => `  (subpath "${escapeSbplString(join(realHomeDir, rel))}")`,
    ),
    ")",
  ];

  const validPorts = [...new Set(options.daemonPorts ?? [])].filter(
    (port) => Number.isInteger(port) && port >= 1 && port <= 65_535,
  );

  const blockedUnixSockets = new Set<string>();
  for (const sockPath of options.blockedSocketPaths ?? []) {
    if (sockPath && sockPath.trim().length > 0) {
      const resolvedSock = resolve(sockPath);
      blockedUnixSockets.add(resolvedSock);
      blockedUnixSockets.add(resolveRealpathOrAncestor(resolvedSock));
      const sockParent = resolveRealpathOrAncestor(dirname(resolvedSock));
      // When sockets are placed in a dedicated fallback directory (e.g. /tmp/ap-<uid>-<hash>),
      // block the socket file itself for file ops as well.
      if (sockParent !== realSandboxDir) {
        lines.push(`(deny file-read* file-write* (literal "${escapeSbplString(resolvedSock)}"))`);
        lines.push(
          `(deny file-read* file-write* (literal "${escapeSbplString(resolveRealpathOrAncestor(resolvedSock))}"))`,
        );
      }
    }
  }
  for (const dockerSock of DOCKER_SOCKET_ABS_PATHS) {
    blockedUnixSockets.add(dockerSock);
  }
  for (const rel of DOCKER_SOCKET_HOME_REL_PATHS) {
    blockedUnixSockets.add(join(realHomeDir, rel));
  }

  if (options.networkMode === "none") {
    lines.push("(deny network*)");
  } else if (options.networkMode === "loopback") {
    lines.push(
      "(deny network*)",
      '(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))',
      '(allow network-outbound (remote tcp "localhost:*"))',
      '(allow network-outbound (remote udp "localhost:*"))',
      `(allow network-bind (local unix-socket (subpath "${escapeSbplString(realSandboxDir)}")))`,
      `(allow network-inbound (local unix-socket (subpath "${escapeSbplString(realSandboxDir)}")))`,
      `(allow network-outbound (remote unix-socket (subpath "${escapeSbplString(realSandboxDir)}")))`,
    );
    for (const port of validPorts) {
      lines.push(`(deny network-outbound (remote ip "localhost:${port}"))`);
    }
  } else {
    // "full": allow external network while still blocking daemon listening ports and daemon/container UDS sockets
    for (const port of validPorts) {
      lines.push(`(deny network-outbound (remote ip "localhost:${port}"))`);
    }
  }

  // Always explicitly deny daemon & container Unix domain sockets (even if under a fallback dir)
  for (const sock of blockedUnixSockets) {
    lines.push(
      `(deny network-outbound (remote unix-socket (literal "${escapeSbplString(sock)}")))`,
    );
  }
  lines.push(
    `(deny network-outbound (remote unix-socket (subpath "${escapeSbplString(realDataDir)}")))`,
  );

  return lines.join("\n");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeVerificationLogDigest(params: {
  readonly exitCode: number | null;
  readonly failedCommandId: string | null;
  readonly logBuffer: Buffer;
  readonly sandboxPaths?: readonly string[];
}): string {
  const tailSlice =
    params.logBuffer.byteLength > LOG_DIGEST_TAIL_BYTES
      ? params.logBuffer.subarray(params.logBuffer.byteLength - LOG_DIGEST_TAIL_BYTES)
      : params.logBuffer;
  let normalized = tailSlice.toString("utf8");

  for (const p of params.sandboxPaths ?? []) {
    if (p.length > 0) {
      normalized = normalized.replace(new RegExp(escapeRegExp(p), "g"), "<SANDBOX>");
    }
  }
  normalized = normalized.replace(
    /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g,
    "<ISO_TS>",
  );
  normalized = normalized.replace(
    /\b\d+(?:\.\d+)?\s*(?:ms|sec|secs|seconds|min|mins|minutes|s|m)\b/gi,
    "<DURATION>",
  );
  normalized = normalized.replace(/\b(?:pid|PID)[=:\s#]+\d+\b/g, "pid=<PID>");

  const payload = JSON.stringify({
    exitCode: params.exitCode,
    failedCommandId: params.failedCommandId,
    tail: normalized,
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function detectSandboxPolicyViolation(params: {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
}): boolean {
  if (params.exitCode === 0 && params.signal === null) {
    return false;
  }
  if (params.signal === "SIGSYS") {
    return true;
  }
  const text = params.output;
  return (
    /\b(?:EROFS|Read-only file system|ENETUNREACH|Network is unreachable)\b/i.test(text) ||
    /\bbwrap:.*(?:permission denied|not permitted|no permissions)/i.test(text) ||
    /\bsandbox-exec:/i.test(text) ||
    /\bSandbox:\s.*deny\(/i.test(text) ||
    /\bOperation not permitted\b/i.test(text) ||
    /\bEPERM:\s*operation not permitted\b/i.test(text) ||
    /\bconnect\s+EPERM\b/i.test(text)
  );
}

function assertSymlinkStaysInsideSandbox(symlinkPath: string, realSandboxDir: string): string {
  let resolvedTarget: string;
  try {
    resolvedTarget = realpathSync(symlinkPath);
  } catch {
    // Broken symlink: resolve the raw link target relative to its parent and check ancestor realpath.
    const rawTarget = readlinkSync(symlinkPath);
    const candidate = isAbsolute(rawTarget) ? rawTarget : resolve(dirname(symlinkPath), rawTarget);
    resolvedTarget = resolveRealpathOrAncestor(candidate);
  }
  if (!isPathInside(resolvedTarget, realSandboxDir)) {
    throw new SandboxConfigurationError(
      "sandbox_workspace_escape",
      `Workspace symlink (${symlinkPath} -> ${resolvedTarget}) escapes sandbox (${realSandboxDir})`,
    );
  }
  return resolvedTarget;
}

/**
 * Validates that no symlink anywhere under `realWorkspaceDir` (including `node_modules` and
 * nested workspace symlinks, even dangling links) resolves outside `<realSandboxDir>` (§2.2 #3).
 */
export function validateSandboxWorkspaceSymlinks(
  realWorkspaceDir: string,
  realSandboxDir: string,
): void {
  const visitDir = (dirPath: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        assertSymlinkStaysInsideSandbox(fullPath, realSandboxDir);
        continue;
      }
      if (entry.name === "node_modules") {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink()) {
          assertSymlinkStaysInsideSandbox(fullPath, realSandboxDir);
          continue;
        }
        if (st.isDirectory()) {
          visitDir(fullPath);
        }
        continue;
      }
      if (entry.isDirectory() && entry.name !== ".git") {
        visitDir(fullPath);
      }
    }
  };

  visitDir(realWorkspaceDir);
}

export async function materializeMergedTree(params: {
  readonly repoPath: string;
  readonly mergedTreeHash: string;
  readonly targetWorkspaceDir: string;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const repoPath = resolve(params.repoPath);
  const gitCommonRes = await execGit(["rev-parse", "--git-common-dir"], {
    cwd: repoPath,
    env: createIsolatedGitEnv(),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  const rawCommonDir = gitCommonRes.stdout.trim();
  const absCommonDir = isAbsolute(rawCommonDir) ? rawCommonDir : resolve(repoPath, rawCommonDir);
  const realCommonDir = realpathSync(absCommonDir);

  await mkdir(params.targetWorkspaceDir, { recursive: true, mode: 0o700 });
  const realTargetDir = realpathSync(params.targetWorkspaceDir);

  const tmpIdxDir = await mkdtemp(join(tmpdir(), "anyprojects-mat-"));
  const tmpIdxPath = join(tmpIdxDir, "index");
  try {
    const env: NodeJS.ProcessEnv = {
      ...createIsolatedGitEnv(),
      GIT_DIR: realCommonDir,
      GIT_INDEX_FILE: tmpIdxPath,
    };
    await execGit(["read-tree", params.mergedTreeHash], {
      cwd: repoPath,
      env,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    // 統合ツリーや通常の検証ツリーに含まれる鍵を展開前に拒否する。
    const protectedFiles = await execGit(["ls-files", "-z", "--", ":(icase,glob)**/control.key"], {
      cwd: repoPath,
      env,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (protectedFiles.stdout)
      throw new SandboxConfigurationError("protected_secret_path", SECRET_PATH_DENIAL);
    await execGit(["checkout-index", "-a", "-f", `--prefix=${realTargetDir}/`], {
      cwd: repoPath,
      env,
      ...(params.signal ? { signal: params.signal } : {}),
    });
  } finally {
    await rm(tmpIdxDir, { recursive: true, force: true });
  }
}

async function resolveHostPnpmStoreDir(hostEnv?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(resolveHostCommand("pnpm", hostEnv), ["store", "path"], {
      windowsHide: true,
      env: createIsolatedGitEnv(hostEnv ?? process.env),
      timeout: 10_000,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export interface VerificationMediaHarvestConfig {
  readonly casStore: MediaCasStore;
  readonly projectId: string | null;
  readonly repoId: string | null;
  readonly source: MediaSourceRef;
  readonly trustLevel: TrustLevel;
  readonly artifactGlobs?: readonly string[];
  readonly now?: () => number;
  readonly nextId?: () => string;
}

export interface RunCommandInSandboxOptions {
  readonly runId: string;
  readonly threadId: string;
  readonly repoPath?: string;
  readonly mergedTreeHash?: string;
  readonly materializeWorkspace?: (targetWorkspaceDir: string) => Promise<void>;
  readonly commands: readonly VerificationCommandSpec[];
  readonly dataDir: string;
  readonly verifyRoot: string;
  readonly processScope: string;
  readonly daemonPorts?: readonly number[];
  readonly blockedSocketPaths?: readonly string[];
  readonly osSandboxAvailable?: boolean;
  readonly sandboxMode: VerificationSandboxMode;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly shimPath?: string;
  readonly signal?: AbortSignal;
  readonly harvestMedia?: VerificationMediaHarvestConfig | false;
}

export interface RunCommandsInSandboxResult {
  readonly status: "passed" | "failed" | "error";
  readonly failureKind: "command_exit" | "timeout" | "signal" | null;
  readonly errorKind: string | null;
  readonly exitCode: number | null;
  readonly failedCommandId: string | null;
  readonly executedCommandIds: readonly string[];
  readonly logBuffer: Buffer;
  readonly logDigest: string;
  readonly envFingerprint: string;
  readonly harvestedMedia?: readonly MediaArtifact[];
  readonly harvestWarnings?: readonly string[];
  readonly releaseMediaLeases?: () => void;
}

const MAX_LOG_HEAD_BYTES = Math.floor(MAX_CAPTURE_LOG_BYTES / 2);
const MAX_LOG_TAIL_BYTES = MAX_CAPTURE_LOG_BYTES - MAX_LOG_HEAD_BYTES;
const CMD_TAIL_CAPTURE_BYTES = LOG_DIGEST_TAIL_BYTES * 2;
const STDIO_CLOSE_GRACE_MS = 500;

/**
 * Retains both the leading and trailing halves of a byte stream up to `maxBytes`
 * so the real tail of failing command output is never dropped when logs exceed 1 MiB.
 */
class HeadTailBuffer {
  private readonly headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private truncated = false;

  constructor(
    private readonly maxHeadBytes: number,
    private readonly maxTailBytes: number,
  ) {}

  append(chunk: Buffer): void {
    if (chunk.byteLength === 0) {
      return;
    }
    let rest = chunk;
    if (this.headBytes < this.maxHeadBytes) {
      const take = Math.min(this.maxHeadBytes - this.headBytes, rest.byteLength);
      this.headChunks.push(rest.subarray(0, take));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.byteLength === 0) {
      return;
    }
    if (this.maxTailBytes <= 0) {
      this.truncated = true;
      return;
    }
    if (rest.byteLength >= this.maxTailBytes) {
      this.tailChunks = [rest.subarray(rest.byteLength - this.maxTailBytes)];
      this.tailBytes = this.maxTailBytes;
      this.truncated = true;
      return;
    }
    this.tailChunks.push(rest);
    this.tailBytes += rest.byteLength;
    while (this.tailBytes > this.maxTailBytes && this.tailChunks.length > 0) {
      const excess = this.tailBytes - this.maxTailBytes;
      const first = this.tailChunks[0];
      if (!first) break;
      if (first.byteLength <= excess) {
        this.tailChunks.shift();
        this.tailBytes -= first.byteLength;
      } else {
        this.tailChunks[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
      this.truncated = true;
    }
  }

  toBuffer(): Buffer {
    if (!this.truncated) {
      return Buffer.concat([...this.headChunks, ...this.tailChunks]);
    }
    const marker = Buffer.from("\n... [verification output truncated] ...\n", "utf8");
    return Buffer.concat([...this.headChunks, marker, ...this.tailChunks]);
  }
}

export function buildVerifyScopeRoot(verifyRoot: string, processScope: string): string {
  const scopeHash = sha256Hex(processScope).slice(0, 24);
  return join(verifyRoot, scopeHash);
}

/**
 * Startup recovery Step 3 helper: removes all stale sandbox run directories under `verifyScopeRoot`.
 */
export async function cleanupStaleVerificationSandboxes(
  verifyScopeRoot: string,
): Promise<readonly string[]> {
  if (!existsSync(verifyScopeRoot)) {
    return [];
  }
  const entries = readdirSync(verifyScopeRoot, { withFileTypes: true });
  const removed: string[] = [];
  for (const entry of entries) {
    const targetPath = join(verifyScopeRoot, entry.name);
    await rm(targetPath, { recursive: true, force: true });
    removed.push(targetPath);
  }
  return removed;
}

/**
 * Materializes `mergedTreeHash` outside `<dataDir>` in `<verifyRoot>/<processScopeHash>/<runId>`,
 * links offline workspace deps cleanly when `pnpm-lock.yaml` is present, runs each command
 * via `process-shim` (+ `sandbox-exec` on macOS), computes normalized `logDigest`, and always
 * cleans up `<sandboxDir>` in `finally`.
 */
export async function runCommandsInVerificationSandbox(
  options: RunCommandInSandboxOptions,
): Promise<RunCommandsInSandboxResult> {
  if (!SAFE_SEGMENT_RE.test(options.runId)) {
    throw new SandboxConfigurationError(
      "sandbox_setup_error",
      `Invalid runId segment for sandbox directory: ${JSON.stringify(options.runId)}`,
    );
  }

  await mkdir(options.verifyRoot, { recursive: true, mode: 0o700 });
  const { realDataDir, realVerifyRoot } = assertVerificationRootOutsideDataDir(
    options.dataDir,
    options.verifyRoot,
  );
  const verifyScopeRoot = buildVerifyScopeRoot(realVerifyRoot, options.processScope);
  await mkdir(verifyScopeRoot, { recursive: true, mode: 0o700 });

  const sandboxDir = join(verifyScopeRoot, options.runId);
  await mkdir(sandboxDir, { recursive: true, mode: 0o700 });

  const realSandboxDir = realpathSync(sandboxDir);
  if (isPathInside(realSandboxDir, realDataDir)) {
    await rm(sandboxDir, { recursive: true, force: true });
    throw new SandboxConfigurationError(
      "sandbox_setup_error",
      `sandboxDir (${realSandboxDir}) resolved inside dataDir (${realDataDir})`,
    );
  }

  const workspaceDir = join(realSandboxDir, "workspace");
  const homeDir = join(realSandboxDir, ".home");
  const tmpDir = join(realSandboxDir, ".tmp");

  const backend =
    options.sandboxMode === "os_sandbox"
      ? await resolveSandboxBackend(options.osSandboxAvailable)
      : "unsandboxed";
  if (options.sandboxMode === "os_sandbox" && backend === "unsandboxed") {
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
    throw new SandboxConfigurationError(
      "sandbox_unavailable",
      "Required OS sandbox is unavailable.",
    );
  }
  const envFingerprint = sandboxFingerprint(backend, options.commands);

  const fullLog = new HeadTailBuffer(MAX_LOG_HEAD_BYTES, MAX_LOG_TAIL_BYTES);
  const executedCommandIds: string[] = [];

  try {
    await Promise.all([
      mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
      mkdir(homeDir, { recursive: true, mode: 0o700 }),
      mkdir(tmpDir, { recursive: true, mode: 0o700 }),
    ]);

    if (options.materializeWorkspace) {
      await options.materializeWorkspace(workspaceDir);
    } else {
      if (!options.repoPath || !options.mergedTreeHash) {
        throw new SandboxConfigurationError(
          "sandbox_setup_error",
          "repoPath and mergedTreeHash are required when materializeWorkspace is not provided",
        );
      }
      await materializeMergedTree({
        repoPath: options.repoPath,
        mergedTreeHash: options.mergedTreeHash,
        targetWorkspaceDir: workspaceDir,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }

    const realWorkspaceDir = realpathSync(workspaceDir);
    const realHomeDir = realpathSync(homeDir);
    const realTmpDir = realpathSync(tmpDir);

    const wrap = (
      executable: string,
      args: readonly string[],
      networkMode: VerificationNetworkMode,
    ) => {
      const policy = {
        realDataDir,
        realSandboxDir,
        networkMode,
        ...(options.daemonPorts ? { daemonPorts: options.daemonPorts } : {}),
        ...(options.blockedSocketPaths ? { blockedSocketPaths: options.blockedSocketPaths } : {}),
      };
      switch (backend) {
        case "linux-bwrap":
          return {
            executable: BWRAP_PATH,
            args: [
              ...buildLinuxBwrapArgs({ ...policy, cwd: realWorkspaceDir }),
              executable,
              ...args,
            ],
          };
        case "macos-seatbelt":
          return {
            executable: MACOS_SANDBOX_EXEC_PATH,
            args: ["-p", buildMacOsSbplProfile(policy), executable, ...args],
          };
        case "unsandboxed":
          return {
            executable:
              process.platform === "win32" && /^git(?:\.exe|\.com)?$/i.test(executable)
                ? gitExecutable()
                : executable,
            args: [...args],
          };
      }
    };

    // Validate ALL workspace symlinks immediately after materialization and BEFORE any package install
    // so a malicious symlink (e.g. `node_modules -> /host/dir`) can never be followed or written to.
    validateSandboxWorkspaceSymlinks(realWorkspaceDir, realSandboxDir);

    if (existsSync(join(realWorkspaceDir, "pnpm-lock.yaml"))) {
      const storeDir = await resolveHostPnpmStoreDir(options.hostEnv);
      const pnpmEnv = buildSanitizedSandboxEnv({
        homeDir: realHomeDir,
        tmpDir: realTmpDir,
        ...(options.hostEnv ? { hostEnv: options.hostEnv } : {}),
      });
      if (storeDir) {
        pnpmEnv.npm_config_store_dir = storeDir;
      }
      // Disable pnpmfile hooks and import via copy so the host pnpm store never needs write access.
      pnpmEnv.npm_config_ignore_pnpmfile = "true";
      pnpmEnv.npm_config_package_import_method = "copy";

      const pnpmArgs = [
        "install",
        "--offline",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
      ];
      const { executable: installExecutable, args: installArgs } = wrap("pnpm", pnpmArgs, "none");
      try {
        await execFileAsync(resolveHostCommand(installExecutable, pnpmEnv), installArgs, {
          windowsHide: true,
          cwd: realWorkspaceDir,
          env: pnpmEnv,
          maxBuffer: 16 * 1024 * 1024,
          timeout: 120_000,
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const buf = Buffer.from(`pnpm install --offline failed: ${msg}\n`, "utf8");
        fullLog.append(buf);
        return {
          status: "error",
          failureKind: null,
          errorKind: "dependency_install_error",
          exitCode: null,
          failedCommandId: null,
          executedCommandIds,
          logBuffer: fullLog.toBuffer(),
          logDigest: normalizeVerificationLogDigest({
            exitCode: null,
            failedCommandId: null,
            logBuffer: buf,
            sandboxPaths: [realSandboxDir, sandboxDir],
          }),
          envFingerprint,
        };
      }
    }

    // Re-validate after dependency linking as well.
    validateSandboxWorkspaceSymlinks(realWorkspaceDir, realSandboxDir);

    const harvestConfig = options.harvestMedia ? options.harvestMedia : null;
    const artifactGlobs = harvestConfig
      ? (harvestConfig.artifactGlobs ?? DEFAULT_VERIFICATION_ARTIFACT_GLOBS)
      : [];
    const artifactMatchers = artifactGlobs.map(compileArtifactGlobMatcher);
    const artifactPrefixes = extractArtifactGlobPrefixes(artifactGlobs);
    const preCommandManifest: PreCommandManifest = harvestConfig
      ? await buildPreCommandArtifactManifest(realWorkspaceDir, artifactMatchers, artifactPrefixes)
      : { entries: new Map(), truncated: false, warnings: [] };

    type CoreSandboxOutcome = Omit<
      RunCommandsInSandboxResult,
      "harvestedMedia" | "harvestWarnings" | "releaseMediaLeases"
    >;
    let commandOutcome: CoreSandboxOutcome | null = null;

    for (const cmd of options.commands) {
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Verification aborted");
      }

      const networkMode = cmd.networkMode ?? DEFAULT_VERIFICATION_NETWORK_MODE;
      const timeoutMs = Math.min(
        MAX_VERIFICATION_COMMAND_TIMEOUT_MS,
        Math.max(100, Math.floor(cmd.timeoutMs ?? DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS)),
      );

      const childEnv = buildSanitizedSandboxEnv({
        homeDir: realHomeDir,
        tmpDir: realTmpDir,
        ...(cmd.envAllowlist ? { envAllowlist: cmd.envAllowlist } : {}),
        ...(options.hostEnv ? { hostEnv: options.hostEnv } : {}),
      });

      const { executable, args } = wrap(cmd.executable, cmd.args, networkMode);

      executedCommandIds.push(cmd.id);
      const header = Buffer.from(`\n=== [${cmd.id}] ${cmd.label} ===\n`, "utf8");
      fullLog.append(header);

      const cmdTail = new HeadTailBuffer(0, CMD_TAIL_CAPTURE_BYTES);

      const shimmed = spawnWithShim({
        command: executable,
        args,
        cwd: realWorkspaceDir,
        env: childEnv,
        threadId: options.threadId,
        ...(options.shimPath ? { shimPath: options.shimPath } : {}),
      });

      shimmed.child.stdin?.on("error", () => undefined);
      shimmed.child.stdin?.end();

      const closePromise = new Promise<void>((resolveClose) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            resolveClose();
          }
        };
        shimmed.child.once("close", finish);
        shimmed.child.once("error", finish);
      });

      shimmed.child.stdout.on("data", (chunk: Buffer) => {
        fullLog.append(chunk);
        cmdTail.append(chunk);
      });
      shimmed.child.stderr.on("data", (chunk: Buffer) => {
        fullLog.append(chunk);
        cmdTail.append(chunk);
      });

      let timedOut = false;
      let aborted = false;

      const onAbort = () => {
        aborted = true;
        void shimmed.stop().catch(() => undefined);
      };
      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        void shimmed.stop().catch(() => undefined);
      }, timeoutMs);
      timer.unref();

      let exitRes: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
      try {
        exitRes = await shimmed.exited;
        await new Promise<void>((resolveWait) => {
          const grace = setTimeout(resolveWait, STDIO_CLOSE_GRACE_MS);
          grace.unref();
          void closePromise.then(() => {
            clearTimeout(grace);
            resolveWait();
          });
        });
      } finally {
        clearTimeout(timer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      }

      if (aborted) {
        throw options.signal?.reason instanceof Error
          ? options.signal.reason
          : new Error("Verification aborted");
      }

      const cmdTailBuffer = cmdTail.toBuffer();
      const cmdOutputText = cmdTailBuffer.toString("utf8");
      const fullLogBuffer = fullLog.toBuffer();

      if (timedOut) {
        commandOutcome = {
          status: "failed",
          failureKind: "timeout",
          errorKind: null,
          exitCode: exitRes.code,
          failedCommandId: cmd.id,
          executedCommandIds,
          logBuffer: fullLogBuffer,
          logDigest: normalizeVerificationLogDigest({
            exitCode: exitRes.code,
            failedCommandId: cmd.id,
            logBuffer: cmdTailBuffer,
            sandboxPaths: [realSandboxDir, sandboxDir],
          }),
          envFingerprint,
        };
        break;
      }

      if (
        backend !== "unsandboxed" &&
        detectSandboxPolicyViolation({
          exitCode: exitRes.code,
          signal: exitRes.signal,
          output: cmdOutputText,
        })
      ) {
        commandOutcome = {
          status: "error",
          failureKind: null,
          errorKind: "sandbox_policy_violation",
          exitCode: exitRes.code,
          failedCommandId: cmd.id,
          executedCommandIds,
          logBuffer: fullLogBuffer,
          logDigest: normalizeVerificationLogDigest({
            exitCode: exitRes.code,
            failedCommandId: cmd.id,
            logBuffer: cmdTailBuffer,
            sandboxPaths: [realSandboxDir, sandboxDir],
          }),
          envFingerprint,
        };
        break;
      }

      if (exitRes.signal !== null) {
        commandOutcome = {
          status: "failed",
          failureKind: "signal",
          errorKind: null,
          exitCode: exitRes.code,
          failedCommandId: cmd.id,
          executedCommandIds,
          logBuffer: fullLogBuffer,
          logDigest: normalizeVerificationLogDigest({
            exitCode: exitRes.code,
            failedCommandId: cmd.id,
            logBuffer: cmdTailBuffer,
            sandboxPaths: [realSandboxDir, sandboxDir],
          }),
          envFingerprint,
        };
        break;
      }

      if (exitRes.code !== 0) {
        commandOutcome = {
          status: "failed",
          failureKind: "command_exit",
          errorKind: null,
          exitCode: exitRes.code,
          failedCommandId: cmd.id,
          executedCommandIds,
          logBuffer: fullLogBuffer,
          logDigest: normalizeVerificationLogDigest({
            exitCode: exitRes.code,
            failedCommandId: cmd.id,
            logBuffer: cmdTailBuffer,
            sandboxPaths: [realSandboxDir, sandboxDir],
          }),
          envFingerprint,
        };
        break;
      }
    }

    if (commandOutcome === null) {
      const fullLogBuffer = fullLog.toBuffer();
      commandOutcome = {
        status: "passed",
        failureKind: null,
        errorKind: null,
        exitCode: 0,
        failedCommandId: null,
        executedCommandIds,
        logBuffer: fullLogBuffer,
        logDigest: normalizeVerificationLogDigest({
          exitCode: 0,
          failedCommandId: null,
          logBuffer: fullLogBuffer,
          sandboxPaths: [realSandboxDir, sandboxDir],
        }),
        envFingerprint,
      };
    }

    // Single pre-cleanup media harvest right before `rm(sandboxDir)` on passed/failed/timeout (skipped on abort).
    if (
      harvestConfig &&
      !options.signal?.aborted &&
      (commandOutcome.status === "passed" || commandOutcome.status === "failed")
    ) {
      const harvested = await harvestVerificationMedia({
        realWorkspaceDir,
        matchers: artifactMatchers,
        prefixes: artifactPrefixes,
        preCommandManifest,
        threadId: options.threadId,
        config: harvestConfig,
      });
      if (options.signal?.aborted) {
        harvested.releaseMediaLeases();
      } else {
        return {
          ...commandOutcome,
          harvestedMedia: harvested.harvestedMedia,
          harvestWarnings: harvested.harvestWarnings,
          releaseMediaLeases: harvested.releaseMediaLeases,
        };
      }
    }

    return commandOutcome;
  } catch (err) {
    if (err instanceof SandboxConfigurationError) {
      fullLog.append(Buffer.from(`${err.message}\n`, "utf8"));
      const fullLogBuffer = fullLog.toBuffer();
      return {
        status: "error",
        failureKind: null,
        errorKind: err.errorKind,
        exitCode: null,
        failedCommandId: null,
        executedCommandIds,
        logBuffer: fullLogBuffer,
        logDigest: normalizeVerificationLogDigest({
          exitCode: null,
          failedCommandId: null,
          logBuffer: fullLogBuffer,
          sandboxPaths: [realSandboxDir, sandboxDir],
        }),
        envFingerprint,
      };
    }
    throw err;
  } finally {
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function escapeGlobLiteralChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * Compiles a verification artifact glob pattern (supporting `** /`, `**`, `*`, `?`, and `{a,b,c}` brace expansion)
 * into a RegExp matching POSIX workspace-relative paths.
 */
export function compileArtifactGlobMatcher(glob: string): RegExp {
  const normalized = normalizePosixRepoPath(glob.trim());
  let regexSrc = "^";
  let i = 0;

  while (i < normalized.length) {
    if (normalized[i] === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regexSrc += "(?:.*/)?";
        i += 3;
        continue;
      }
      regexSrc += ".*";
      i += 2;
      continue;
    }
    const ch = normalized[i] as string;
    if (ch === "*") {
      regexSrc += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regexSrc += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "{") {
      const closeIdx = normalized.indexOf("}", i + 1);
      if (closeIdx > i) {
        const inner = normalized.slice(i + 1, closeIdx);
        const alternatives = inner.split(",").map((alt) =>
          alt
            .split("")
            .map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : escapeGlobLiteralChar(c)))
            .join(""),
        );
        regexSrc += `(?:${alternatives.join("|")})`;
        i = closeIdx + 1;
        continue;
      }
    }
    regexSrc += escapeGlobLiteralChar(ch);
    i += 1;
  }

  regexSrc += "$";
  return new RegExp(regexSrc);
}

interface PreCommandManifestEntry {
  readonly sha256: string | null;
  readonly size: number;
}

interface PreCommandManifest {
  readonly entries: ReadonlyMap<string, PreCommandManifestEntry>;
  readonly truncated: boolean;
  readonly warnings: readonly string[];
}

/**
 * Extracts static leading directory prefixes from artifact globs (e.g. `test-results` from
 * `test-results/** /*.png`). Falls back to `[""]` (workspace root) only if any glob begins
 * with a wildcard (`*`, `?`, `{`, `[`).
 */
export function extractArtifactGlobPrefixes(globs: readonly string[]): readonly string[] {
  const rawPrefixes: string[] = [];
  for (const glob of globs) {
    const normalized = normalizePosixRepoPath(glob.trim());
    if (!normalized) {
      continue;
    }
    const segments = normalized.split("/");
    const literalSegments: string[] = [];
    for (const seg of segments) {
      if (!seg || /[*?{[]/.test(seg)) {
        break;
      }
      literalSegments.push(seg);
    }
    // Exclude the final literal filename if the entire glob has no wildcards (rare literal path).
    if (literalSegments.length === segments.length && literalSegments.length > 0) {
      literalSegments.pop();
    }
    if (literalSegments.length === 0) {
      return [""];
    }
    rawPrefixes.push(literalSegments.join("/"));
  }
  const unique = Array.from(new Set(rawPrefixes)).sort((a, b) => a.length - b.length);
  const minimal: string[] = [];
  for (const prefix of unique) {
    if (!minimal.some((parent) => prefix === parent || prefix.startsWith(`${parent}/`))) {
      minimal.push(prefix);
    }
  }
  return minimal;
}

async function traverseArtifactPrefixes(
  realWorkspaceDir: string,
  prefixes: readonly string[],
): Promise<{
  readonly files: ReadonlyArray<{
    readonly relativePath: string;
    readonly size: number;
  }>;
  readonly warnings: readonly string[];
  readonly truncated: boolean;
}> {
  if (prefixes.length === 0) {
    return { files: [], warnings: [], truncated: false };
  }
  if (prefixes.includes("")) {
    const traversed = await traverseDirectoryNoSymlinks(realWorkspaceDir);
    return {
      files: traversed.files,
      warnings: traversed.warnings,
      truncated: traversed.truncated,
    };
  }
  const files: Array<{ readonly relativePath: string; readonly size: number }> = [];
  const warnings: string[] = [];
  let truncated = false;

  for (const prefix of prefixes) {
    let cursor = realWorkspaceDir;
    let skipPrefix = false;
    for (const segment of prefix.split("/")) {
      if (!segment) {
        continue;
      }
      cursor = join(cursor, segment);
      let st: Awaited<ReturnType<typeof lstat>>;
      try {
        st = await lstat(cursor);
      } catch {
        // Directory does not exist yet (e.g. test-results/ before tests run): 0 pre-existing files.
        skipPrefix = true;
        break;
      }
      if (st.isSymbolicLink()) {
        warnings.push(`Skipped symbolic link artifact root ${prefix}`);
        truncated = true;
        skipPrefix = true;
        break;
      }
      if (!st.isDirectory()) {
        skipPrefix = true;
        break;
      }
    }
    if (skipPrefix) {
      continue;
    }
    const resolvedPrefix = await realpath(cursor).catch(() => null);
    if (
      !resolvedPrefix ||
      (resolvedPrefix !== realWorkspaceDir &&
        !resolvedPrefix.startsWith(`${realWorkspaceDir}${sep}`))
    ) {
      warnings.push(`Skipped out-of-workspace artifact root ${prefix}`);
      truncated = true;
      continue;
    }
    const traversed = await traverseDirectoryNoSymlinks(resolvedPrefix);
    for (const w of traversed.warnings) {
      warnings.push(w);
    }
    if (traversed.truncated) {
      truncated = true;
    }
    for (const f of traversed.files) {
      files.push({
        relativePath: `${prefix}/${normalizePosixRepoPath(f.relativePath)}`,
        size: f.size,
      });
    }
  }

  return { files, warnings, truncated };
}

async function buildPreCommandArtifactManifest(
  realWorkspaceDir: string,
  matchers: readonly RegExp[],
  prefixes: readonly string[],
): Promise<PreCommandManifest> {
  const entries = new Map<string, PreCommandManifestEntry>();
  if (matchers.length === 0) {
    return { entries, truncated: false, warnings: [] };
  }
  const traversed = await traverseArtifactPrefixes(realWorkspaceDir, prefixes);
  for (const file of traversed.files) {
    const relPosix = normalizePosixRepoPath(file.relativePath);
    if (!matchers.some((m) => m.test(relPosix))) {
      continue;
    }
    const hashed = await hashVerifiedFileForManifest({
      rootDir: realWorkspaceDir,
      relativePath: file.relativePath,
    });
    entries.set(file.relativePath, {
      sha256: hashed?.sha256 ?? null,
      size: hashed?.size ?? file.size,
    });
  }
  return {
    entries,
    truncated: traversed.truncated,
    warnings: traversed.warnings,
  };
}

async function harvestVerificationMedia(params: {
  readonly realWorkspaceDir: string;
  readonly matchers: readonly RegExp[];
  readonly prefixes: readonly string[];
  readonly preCommandManifest: PreCommandManifest;
  readonly threadId: string;
  readonly config: VerificationMediaHarvestConfig;
}): Promise<{
  readonly harvestedMedia: readonly MediaArtifact[];
  readonly harvestWarnings: readonly string[];
  readonly releaseMediaLeases: () => void;
}> {
  const { realWorkspaceDir, matchers, prefixes, preCommandManifest, threadId, config } = params;
  const harvestedMedia: MediaArtifact[] = [];
  const harvestWarnings: string[] = [];
  const leaseReleases: Array<() => void> = [];
  const releaseMediaLeases = () => {
    while (leaseReleases.length > 0) {
      const release = leaseReleases.pop();
      try {
        release?.();
      } catch {
        // best-effort lease release
      }
    }
  };

  if (matchers.length === 0) {
    return { harvestedMedia, harvestWarnings, releaseMediaLeases };
  }

  try {
    for (const w of preCommandManifest.warnings) {
      harvestWarnings.push(`Pre-command scan: ${w}`);
    }
    if (preCommandManifest.truncated) {
      harvestWarnings.push(
        "Pre-command artifact manifest was truncated; unseen paths will not be certified as newly generated (INV-MED-002)",
      );
    }

    const traversed = await traverseArtifactPrefixes(realWorkspaceDir, prefixes);
    for (const w of traversed.warnings) {
      harvestWarnings.push(w);
    }

    const candidates = traversed.files
      .filter((f) => matchers.some((m) => m.test(normalizePosixRepoPath(f.relativePath))))
      .sort((a, b) =>
        a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
      );

    let totalBytes = 0;
    const now = config.now ?? (() => Date.now());
    const nextId = config.nextId ?? (() => ulid());

    for (const candidate of candidates) {
      if (harvestedMedia.length >= MAX_ARTIFACTS_PER_SOURCE) {
        harvestWarnings.push(
          `Harvested max ${MAX_ARTIFACTS_PER_SOURCE} media artifacts; skipping remaining matches`,
        );
        break;
      }

      const preEntry = preCommandManifest.entries.get(candidate.relativePath);
      if (preCommandManifest.truncated && !preEntry) {
        harvestWarnings.push(
          `Skipped ${candidate.relativePath}: cannot verify post-command provenance because pre-command manifest was truncated (INV-MED-002)`,
        );
        continue;
      }
      const ingested = await config.casStore.ingestFromWorkspace({
        rootDir: realWorkspaceDir,
        relativePath: candidate.relativePath,
        ...(preEntry?.sha256 ? { skipIfSha256Equals: preEntry.sha256 } : {}),
        onSizeKnown: (statSize) => {
          if (totalBytes + statSize > MAX_SOURCE_TOTAL_ARTIFACT_BYTES) {
            return `Skipped ${candidate.relativePath}: total harvested media exceeds ${MAX_SOURCE_TOTAL_ARTIFACT_BYTES} bytes`;
          }
          return null;
        },
      });

      if (!ingested.ok) {
        if (ingested.unchanged) {
          // INV-MED-002: pre-existing unchanged file silently excluded.
          continue;
        }
        harvestWarnings.push(`Skipped ${candidate.relativePath}: ${ingested.message}`);
        continue;
      }

      leaseReleases.push(ingested.releaseLease);
      totalBytes += ingested.byteLength;
      harvestedMedia.push({
        id: nextId(),
        projectId: config.projectId,
        repoId: config.repoId,
        threadId,
        source: config.source,
        commandId: null,
        kind: ingested.kind,
        relativePath: ingested.relativePath,
        mimeType: ingested.mimeType,
        byteLength: ingested.byteLength,
        sha256: ingested.sha256,
        width: ingested.width,
        height: ingested.height,
        durationMs: null,
        trustLevel: config.trustLevel,
        availability: "available",
        createdAt: now(),
      });
    }
  } catch (err) {
    harvestWarnings.push(
      `Verification media harvest warning: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return { harvestedMedia, harvestWarnings, releaseMediaLeases };
}
