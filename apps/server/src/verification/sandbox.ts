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
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS,
  DEFAULT_VERIFICATION_NETWORK_MODE,
  MAX_VERIFICATION_COMMAND_TIMEOUT_MS,
  sha256Hex,
  type VerificationCommandSpec,
  type VerificationNetworkMode,
} from "@anyprojects/contracts";
import { spawnWithShim } from "@anyprojects/mcp-bridge";
import { createIsolatedGitEnv } from "../git/checkpoint.js";

const execFileAsync = promisify(execFile);

const MACOS_SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LOG_DIGEST_TAIL_BYTES = 16 * 1024;
const MAX_CAPTURE_LOG_BYTES = 1024 * 1024;

const SENSITIVE_HOME_REL_PATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".config/gh",
  ".config/gcloud",
  ".config/op",
  ".kube",
  ".docker",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
] as const;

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

export function buildSanitizedSandboxEnv(options: {
  readonly homeDir: string;
  readonly tmpDir: string;
  readonly envAllowlist?: readonly string[];
  readonly hostEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const hostEnv = options.hostEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};

  for (const baseKey of ["PATH", "LANG", "LC_ALL"] as const) {
    const val = hostEnv[baseKey];
    if (typeof val === "string") {
      env[baseKey] = val;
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

  env.HOME = options.homeDir;
  env.TMPDIR = options.tmpDir;
  env.TMP = options.tmpDir;
  env.TEMP = options.tmpDir;
  return env;
}

const DOCKER_SOCKET_ABS_PATHS = ["/var/run/docker.sock", "/private/var/run/docker.sock"] as const;

const DOCKER_SOCKET_HOME_REL_PATHS = [
  ".docker/run/docker.sock",
  ".colima/default/docker.sock",
  ".orbstack/run/docker.sock",
  ".rd/docker.sock",
] as const;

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
  const gitCommonRes = await execFileAsync("git", ["rev-parse", "--git-common-dir"], {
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
    await execFileAsync("git", ["read-tree", params.mergedTreeHash], {
      cwd: repoPath,
      env,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    await execFileAsync("git", ["checkout-index", "-a", "-f", `--prefix=${realTargetDir}/`], {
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
    const { stdout } = await execFileAsync("pnpm", ["store", "path"], {
      env: createIsolatedGitEnv(hostEnv ?? process.env),
      timeout: 10_000,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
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
  readonly sandboxMode: "os_sandbox" | "human_approved_unsandboxed";
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly shimPath?: string;
  readonly signal?: AbortSignal;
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

  const sandboxAvailable = isOsSandboxAvailable(options.osSandboxAvailable);
  if (options.sandboxMode === "os_sandbox" && !sandboxAvailable) {
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
    throw new SandboxConfigurationError(
      "sandbox_unavailable",
      "OS sandbox was required (sandboxMode=os_sandbox), but sandbox-exec is unavailable.",
    );
  }
  const useOsSandbox = options.sandboxMode === "os_sandbox";

  const envFingerprint = sha256Hex(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      sandboxMode: options.sandboxMode,
      useOsSandbox,
      modes: options.commands.map((c) => c.networkMode ?? DEFAULT_VERIFICATION_NETWORK_MODE),
    }),
  );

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
      const installExecutable = useOsSandbox ? MACOS_SANDBOX_EXEC_PATH : "pnpm";
      const installArgs = useOsSandbox
        ? [
            "-p",
            buildMacOsSbplProfile({
              realDataDir,
              realSandboxDir,
              networkMode: "none",
              ...(options.daemonPorts ? { daemonPorts: options.daemonPorts } : {}),
              ...(options.blockedSocketPaths
                ? { blockedSocketPaths: options.blockedSocketPaths }
                : {}),
            }),
            "pnpm",
            ...pnpmArgs,
          ]
        : pnpmArgs;

      try {
        await execFileAsync(installExecutable, installArgs, {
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

      const executable = useOsSandbox ? MACOS_SANDBOX_EXEC_PATH : cmd.executable;
      const args = useOsSandbox
        ? [
            "-p",
            buildMacOsSbplProfile({
              realDataDir,
              realSandboxDir,
              networkMode,
              ...(options.daemonPorts ? { daemonPorts: options.daemonPorts } : {}),
              ...(options.blockedSocketPaths
                ? { blockedSocketPaths: options.blockedSocketPaths }
                : {}),
            }),
            cmd.executable,
            ...cmd.args,
          ]
        : [...cmd.args];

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
        return {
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
      }

      if (
        useOsSandbox &&
        detectSandboxPolicyViolation({
          exitCode: exitRes.code,
          signal: exitRes.signal,
          output: cmdOutputText,
        })
      ) {
        return {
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
      }

      if (exitRes.signal !== null) {
        return {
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
      }

      if (exitRes.code !== 0) {
        return {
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
      }
    }

    const fullLogBuffer = fullLog.toBuffer();
    return {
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
