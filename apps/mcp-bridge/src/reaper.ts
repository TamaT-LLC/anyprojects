import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { readProcStat } from "./proc.js";
import {
  DEFAULT_SHIM_GRACE_MS,
  PROCESS_SCOPE_ENV,
  resolveProcessShimPath,
  THREAD_MARKER_ENV,
} from "./shim.js";

const execFileAsync = promisify(execFile);

const PS_MAX_BUFFER = 32 * 1024 * 1024;
const KILL_POLL_INITIAL_MS = 5;
const KILL_POLL_MAX_MS = 25;
const SIGKILL_CONFIRM_MAX_MS = 25;
const LINUX_PROC_READ_CONCURRENCY = 32;
const MAX_PS_INSPECT_CONCURRENCY = 2;
const MAX_INSPECT_SPAWN_RETRIES = 3;
const INSPECT_RETRY_BASE_MS = 15;
const MAX_ANCESTOR_HOPS = 64;
const TRANSIENT_SPAWN_ERROR_CODES: ReadonlySet<string> = new Set([
  "EAGAIN",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
]);

const PS_INFO_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/;

const PS_ENV_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

const THREAD_MARKER_TOKEN_RE = new RegExp(
  `(?:^|\\s)${THREAD_MARKER_ENV}=([A-Za-z0-9_.:-]{1,128})(?=\\s|$)`,
);
const THREAD_MARKER_VALUE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const THREAD_MARKER_ENV_PREFIX = `${THREAD_MARKER_ENV}=`;
const PROCESS_SCOPE_ENV_PREFIX = `${PROCESS_SCOPE_ENV}=`;
const PROCESS_SCOPE_TOKEN_RE = new RegExp(`(?:^|\\s)${PROCESS_SCOPE_ENV}=(\\S+)`);

export interface RecordedProcess {
  readonly pid: number;
  readonly pgid: number;
  readonly startTime: string;
  readonly threadId?: string | undefined;
  readonly engine?: string | undefined;
}

export interface OsProcessInfo {
  readonly pid: number;
  readonly pgid: number;
  readonly ppid: number;
  readonly startTime: string;
}

export interface ThreadMarkerProcess extends OsProcessInfo {
  readonly threadId: string;
  readonly command: string;
}

export interface ScanThreadMarkersOptions {
  /** 指定した場合は同じ所有者のマーカーを持つプロセスだけを返す。 */
  readonly processScope?: string | undefined;
  /** Optional predicate to filter matching `ANYPROJECTS_THREAD_ID` values. */
  readonly matchThreadId?: ((threadId: string) => boolean) | undefined;
  /** Additional PIDs to exclude from results. */
  readonly excludePids?: readonly number[] | undefined;
  /** Additional PGIDs to exclude from results. */
  readonly excludePgids?: readonly number[] | undefined;
}

export interface ReapOptions extends ScanThreadMarkersOptions {
  /** Recorded subprocesses from SQLite `processes` table to verify before killing. */
  readonly recorded?: readonly RecordedProcess[] | undefined;
  /** 所有者または対象スレッドが指定されたときにマーカーを走査する。既定は有効。 */
  readonly scanThreadMarkers?: boolean | undefined;
  /** Grace period between SIGTERM and SIGKILL in ms (default: 5000). */
  readonly graceMs?: number | undefined;
  /** When true, performs verification & scanning without sending any signals. */
  readonly dryRun?: boolean | undefined;
}

export type ReapedRecordOutcome =
  | {
      readonly record: RecordedProcess;
      readonly status: "killed";
      readonly signal: "SIGTERM" | "SIGKILL";
    }
  | {
      readonly record: RecordedProcess;
      readonly status: "would_kill";
    }
  | {
      readonly record: RecordedProcess;
      readonly status: "skipped";
      readonly reason: "invalid_record" | "protected_self" | "not_found" | "identity_mismatch";
    };

export type ReapedMarkerOutcome =
  | {
      readonly process: ThreadMarkerProcess;
      readonly status: "killed";
      readonly signal: "SIGTERM" | "SIGKILL";
    }
  | {
      readonly process: ThreadMarkerProcess;
      readonly status: "would_kill";
    }
  | {
      readonly process: ThreadMarkerProcess;
      readonly status: "skipped";
      readonly reason: "protected_self" | "already_dead" | "identity_mismatch";
    };

export interface ReapReport {
  readonly recorded: readonly ReapedRecordOutcome[];
  readonly markers: readonly ReapedMarkerOutcome[];
}

export function normalizeStartTime(startTime: string): string {
  return startTime.trim().replace(/\s+/g, " ");
}

type InspectProcessResult =
  | { readonly kind: "found"; readonly info: OsProcessInfo }
  | { readonly kind: "not_found" }
  | { readonly kind: "inspect_error"; readonly error: Error };

function isEmptyProcessOutput(output: unknown): boolean {
  if (output === undefined || output === null) {
    return true;
  }
  if (typeof output === "string") {
    return output.trim().length === 0;
  }
  if (Buffer.isBuffer(output)) {
    return output.toString("utf8").trim().length === 0;
  }
  return false;
}

function isPsProcessMissingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const err = error as {
    readonly code?: unknown;
    readonly signal?: unknown;
    readonly killed?: unknown;
    readonly stdout?: unknown;
    readonly stderr?: unknown;
  };
  // When `ps -p <pid>` runs normally and finds no matching PID, both BSD ps and procps-ng exit
  // with code 1 and empty stdout/stderr. Non-empty stderr or any other exit status indicates a
  // `ps` execution failure rather than confirmed process absence.
  return (
    err.code === 1 &&
    !err.killed &&
    !err.signal &&
    isEmptyProcessOutput(err.stdout) &&
    isEmptyProcessOutput(err.stderr)
  );
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function createConcurrencyLimiter(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  const maxConcurrent = Math.max(1, Math.floor(limit));
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    } else {
      active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = waiters.shift();
      if (next) {
        next();
      } else {
        active -= 1;
      }
    }
  };
}

async function inspectProcessDetailed(pid: number): Promise<InspectProcessResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { kind: "not_found" };
  }
  for (let attempt = 0; attempt <= MAX_INSPECT_SPAWN_RETRIES; attempt += 1) {
    try {
      if (process.platform === "win32") {
        const { stdout } = await execFileAsync(
          resolveProcessShimPath(),
          ["--inspect", String(pid)],
          { windowsHide: true },
        );
        const startTime = stdout.trim();
        if (!/^win32:\d+$/.test(startTime)) throw new Error("Invalid process identity");
        return { kind: "found", info: { pid, pgid: pid, ppid: 0, startTime } };
      }
      if (process.platform === "linux") {
        return { kind: "found", info: await readProcStat(pid) };
      }
      const { stdout } = await execFileAsync(
        "ps",
        ["-p", String(pid), "-o", "pid=,pgid=,ppid=,lstart="],
        {
          env: { ...process.env, LC_ALL: "C" },
          encoding: "utf8",
        },
      );
      const firstLine = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (!firstLine) {
        return { kind: "not_found" };
      }
      const match = PS_INFO_LINE_RE.exec(firstLine);
      if (!match?.[1] || !match[2] || !match[3] || !match[4]) {
        return {
          kind: "inspect_error",
          error: new Error(`Unexpected ps output while inspecting PID ${String(pid)}`),
        };
      }
      return {
        kind: "found",
        info: {
          pid: Number.parseInt(match[1], 10),
          pgid: Number.parseInt(match[2], 10),
          ppid: Number.parseInt(match[3], 10),
          startTime: match[4].trim(),
        },
      };
    } catch (error) {
      if (
        process.platform === "linux"
          ? ["ENOENT", "ESRCH"].includes(getErrnoCode(error) ?? "")
          : process.platform === "win32"
            ? (error as { code?: unknown }).code === 3
            : isPsProcessMissingError(error)
      ) {
        return { kind: "not_found" };
      }
      const errno = getErrnoCode(error);
      if (
        errno !== undefined &&
        TRANSIENT_SPAWN_ERROR_CODES.has(errno) &&
        attempt < MAX_INSPECT_SPAWN_RETRIES
      ) {
        await delay(INSPECT_RETRY_BASE_MS * 2 ** attempt);
        continue;
      }
      return {
        kind: "inspect_error",
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }
  return {
    kind: "inspect_error",
    error: new Error(`Failed to inspect PID ${String(pid)} after retries`),
  };
}

/**
 * Inspects a single PID via `ps` (`LC_ALL=C`) to obtain its current `(pid, pgid, ppid, startTime)`.
 */
export async function inspectProcess(pid: number): Promise<OsProcessInfo | null> {
  const result = await inspectProcessDetailed(pid);
  return result.kind === "found" ? result.info : null;
}

/**
 * Verifies `(pid, pgid, start_time)` against live OS process info to prevent killing
 * an unrelated process after OS PID reuse.
 */
export function verifyProcessIdentity(
  record: RecordedProcess,
  actual: OsProcessInfo | null,
): boolean {
  if (!actual) {
    return false;
  }
  if (!Number.isInteger(record.pid) || record.pid <= 1) {
    return false;
  }
  if (!Number.isInteger(record.pgid) || record.pgid <= 1) {
    return false;
  }
  const expectedStart = normalizeStartTime(record.startTime);
  if (expectedStart.length === 0) {
    return false;
  }
  return (
    actual.pid === record.pid &&
    actual.pgid === record.pgid &&
    normalizeStartTime(actual.startTime) === expectedStart
  );
}

/**
 * Captures a single-call OS process table snapshot (`pid -> OsProcessInfo`) via `ps`
 * so ancestor protection walking and recorded-PID verification avoid N+M serial `ps` spawns.
 */
async function snapshotOsProcesses(): Promise<Map<number, OsProcessInfo> | null> {
  if (process.platform === "linux" || process.platform === "win32") return null;
  const psArgs =
    process.platform === "darwin"
      ? ["-ax", "-o", "pid=,pgid=,ppid=,lstart="]
      : ["-e", "-o", "pid=,pgid=,ppid=,lstart="];
  try {
    const { stdout } = await execFileAsync("ps", psArgs, {
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf8",
      maxBuffer: PS_MAX_BUFFER,
    });
    const map = new Map<number, OsProcessInfo>();
    let start = 0;
    const len = stdout.length;
    while (start < len) {
      let end = stdout.indexOf("\n", start);
      if (end === -1) {
        end = len;
      }
      const lineEnd = end > start && stdout.charCodeAt(end - 1) === 0x0d ? end - 1 : end;
      if (lineEnd > start) {
        const match = PS_INFO_LINE_RE.exec(stdout.slice(start, lineEnd));
        if (match?.[1] && match[2] && match[3] && match[4]) {
          const pid = Number.parseInt(match[1], 10);
          map.set(pid, {
            pid,
            pgid: Number.parseInt(match[2], 10),
            ppid: Number.parseInt(match[3], 10),
            startTime: match[4].trim(),
          });
        }
      }
      start = end + 1;
    }
    return map;
  } catch {
    return null;
  }
}

async function collectProtectedIdentities(
  excludePids?: readonly number[],
  excludePgids?: readonly number[],
  processTable?: ReadonlyMap<number, OsProcessInfo> | null,
): Promise<{ readonly pids: Set<number>; readonly pgids: Set<number> }> {
  const pids = new Set<number>([0, 1, process.pid, process.ppid]);
  const pgids = new Set<number>([0, 1]);

  if (excludePids) {
    for (const p of excludePids) {
      pids.add(p);
    }
  }
  if (excludePgids) {
    for (const g of excludePgids) {
      pgids.add(g);
    }
  }

  const table = processTable === undefined ? await snapshotOsProcesses() : processTable;
  let cursor = process.pid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cursor > 1; hop++) {
    const info = table !== null ? (table.get(cursor) ?? null) : await inspectProcess(cursor);
    if (!info) {
      break;
    }
    pids.add(info.pid);
    if (hop === 0) {
      pgids.add(info.pgid);
    }
    if (info.ppid <= 1 || pids.has(info.ppid)) {
      pids.add(info.ppid);
      break;
    }
    cursor = info.ppid;
  }

  return { pids, pgids };
}

function isTargetAlive(pid: number, pgid: number, isGroup: boolean): boolean {
  try {
    process.kill(isGroup ? -pgid : pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function sendSignalSafe(target: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

/**
 * Terminates a target process group (or individual PID) with `SIGTERM`, waits up to `graceMs`,
 * and escalates to `SIGKILL` if still alive.
 */
export async function killProcessTarget(
  target: { readonly pid: number; readonly pgid: number; readonly killGroup: boolean },
  graceMs: number = DEFAULT_SHIM_GRACE_MS,
): Promise<"SIGTERM" | "SIGKILL"> {
  const signalTarget = target.killGroup ? -target.pgid : target.pid;
  sendSignalSafe(signalTarget, "SIGTERM");
  if (target.killGroup) {
    sendSignalSafe(target.pid, "SIGTERM");
  }

  const deadline = Date.now() + Math.max(0, graceMs);
  let pollMs = KILL_POLL_INITIAL_MS;
  while (Date.now() < deadline) {
    const alive =
      isTargetAlive(target.pid, target.pgid, target.killGroup) ||
      (target.killGroup && isTargetAlive(target.pid, target.pgid, false));
    if (!alive) {
      return "SIGTERM";
    }
    await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    pollMs = Math.min(KILL_POLL_MAX_MS, pollMs * 2);
  }

  const stillAlive =
    isTargetAlive(target.pid, target.pgid, target.killGroup) ||
    (target.killGroup && isTargetAlive(target.pid, target.pgid, false));
  if (!stillAlive) {
    return "SIGTERM";
  }

  sendSignalSafe(signalTarget, "SIGKILL");
  if (target.killGroup) {
    sendSignalSafe(target.pid, "SIGKILL");
  }
  // Brief adaptive yield so kernel reaps killed processes before returning without always sleeping 25ms.
  const confirmDeadline = Date.now() + SIGKILL_CONFIRM_MAX_MS;
  let confirmPollMs = 2;
  while (Date.now() < confirmDeadline) {
    const aliveAfterKill =
      isTargetAlive(target.pid, target.pgid, target.killGroup) ||
      (target.killGroup && isTargetAlive(target.pid, target.pgid, false));
    if (!aliveAfterKill) {
      break;
    }
    await delay(Math.min(confirmPollMs, Math.max(1, confirmDeadline - Date.now())));
    confirmPollMs = Math.min(10, confirmPollMs * 2);
  }
  return "SIGKILL";
}

async function readProcEnvironThreadId(
  pid: number,
  processScope?: string,
): Promise<string | undefined> {
  try {
    const raw = await readFile(`/proc/${pid}/environ`, "utf8");
    const expectedScope =
      processScope !== undefined ? `${PROCESS_SCOPE_ENV_PREFIX}${processScope}` : undefined;
    let scopeMatched = expectedScope === undefined;
    let threadId: string | undefined;
    let start = 0;
    const len = raw.length;
    while (start < len) {
      let end = raw.indexOf("\0", start);
      if (end === -1) {
        end = len;
      }
      if (
        !scopeMatched &&
        expectedScope !== undefined &&
        end - start === expectedScope.length &&
        raw.startsWith(expectedScope, start)
      ) {
        scopeMatched = true;
      } else if (threadId === undefined && raw.startsWith(THREAD_MARKER_ENV_PREFIX, start)) {
        const value = raw.slice(start + THREAD_MARKER_ENV_PREFIX.length, end);
        if (THREAD_MARKER_VALUE_RE.test(value)) {
          threadId = value;
        }
      }
      if (scopeMatched && threadId !== undefined) {
        return threadId;
      }
      start = end + 1;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function fetchMarkerPsStdout(): Promise<string | null> {
  if (process.platform === "linux" || process.platform === "win32") return null;
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : undefined;
  const isDarwin = process.platform === "darwin";
  const psArgs = isDarwin
    ? [
        ...(uid !== undefined ? ["-u", uid] : ["-e"]),
        "-Eww",
        "-o",
        "pid=,pgid=,ppid=,lstart=,command=",
      ]
    : [...(uid !== undefined ? ["-u", uid] : ["-e"]), "-o", "pid=,pgid=,ppid=,lstart=,command="];

  try {
    const result = await execFileAsync("ps", psArgs, {
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf8",
      maxBuffer: PS_MAX_BUFFER,
    });
    return result.stdout;
  } catch {
    return null;
  }
}

function getDarwinMarkerNeedle(processScope?: string): string {
  return processScope !== undefined
    ? `${PROCESS_SCOPE_ENV_PREFIX}${processScope}`
    : THREAD_MARKER_ENV_PREFIX;
}

function hasDarwinMarkerHit(stdout: string, processScope?: string): boolean {
  if (stdout.indexOf(THREAD_MARKER_ENV_PREFIX) === -1) {
    return false;
  }
  return (
    processScope === undefined ||
    stdout.indexOf(`${PROCESS_SCOPE_ENV_PREFIX}${processScope}`) !== -1
  );
}

async function scanThreadMarkerProcessesWithProtected(
  protectedIds: { readonly pids: ReadonlySet<number>; readonly pgids: ReadonlySet<number> },
  options?: ScanThreadMarkersOptions,
  preFetchedStdout?: string | null,
): Promise<ThreadMarkerProcess[]> {
  const isDarwin = process.platform === "darwin";
  if (process.platform === "linux") {
    const uid = process.getuid?.();
    const entries = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
    const results: ThreadMarkerProcess[] = [];
    for (let i = 0; i < entries.length; i += LINUX_PROC_READ_CONCURRENCY) {
      const batch = entries.slice(i, i + LINUX_PROC_READ_CONCURRENCY);
      const rows = await Promise.all(
        batch.map(async (name) => {
          const pid = Number(name);
          if (protectedIds.pids.has(pid)) return;
          try {
            const info = await readProcStat(pid);
            if (protectedIds.pgids.has(info.pgid) || (await stat(`/proc/${pid}`)).uid !== uid)
              return;
            const threadId = await readProcEnvironThreadId(pid, options?.processScope);
            if (!threadId) return;
            const command = (await readFile(`/proc/${pid}/cmdline`, "utf8"))
              .slice(0, 200)
              .replaceAll("\0", " ")
              .trimEnd();
            return { ...info, threadId, command };
          } catch {
            // 列挙後に終了したプロセスや参照できないプロセスは候補から除外する。
            return;
          }
        }),
      );
      for (const row of rows) {
        if (row && (!options?.matchThreadId || options.matchThreadId(row.threadId)))
          results.push(row);
      }
    }
    return results;
  }
  const stdout = preFetchedStdout !== undefined ? preFetchedStdout : await fetchMarkerPsStdout();
  if (stdout === null) {
    return [];
  }

  const matches: ThreadMarkerProcess[] = [];

  if (isDarwin) {
    // Fast-path over multi-MB `ps -Eww` stdout: jump directly to matching env markers via C++ indexOf
    // so non-matching lines are never sliced or regex-parsed.
    const needle = getDarwinMarkerNeedle(options?.processScope);
    const len = stdout.length;
    let searchPos = 0;
    while (searchPos < len) {
      const hit = stdout.indexOf(needle, searchPos);
      if (hit === -1) {
        break;
      }
      const lineStart = stdout.lastIndexOf("\n", hit) + 1;
      let lineBreak = stdout.indexOf("\n", hit);
      if (lineBreak === -1) {
        lineBreak = len;
      }
      searchPos = lineBreak + 1;
      const lineEnd =
        lineBreak > lineStart && stdout.charCodeAt(lineBreak - 1) === 0x0d
          ? lineBreak - 1
          : lineBreak;
      if (lineEnd <= lineStart) {
        continue;
      }
      const rawLine = stdout.slice(lineStart, lineEnd);
      if (options?.processScope !== undefined && !rawLine.includes(THREAD_MARKER_ENV_PREFIX)) {
        continue;
      }
      const parsed = PS_ENV_LINE_RE.exec(rawLine);
      if (!parsed?.[1] || !parsed[2] || !parsed[3] || !parsed[4] || parsed[5] === undefined) {
        continue;
      }
      const pid = Number.parseInt(parsed[1], 10);
      const pgid = Number.parseInt(parsed[2], 10);
      if (protectedIds.pids.has(pid) || protectedIds.pgids.has(pgid)) {
        continue;
      }
      const commandAndEnv = parsed[5];
      if (
        options?.processScope !== undefined &&
        PROCESS_SCOPE_TOKEN_RE.exec(commandAndEnv)?.[1] !== options.processScope
      ) {
        continue;
      }
      const threadId = THREAD_MARKER_TOKEN_RE.exec(commandAndEnv)?.[1];
      if (!threadId) {
        continue;
      }
      if (options?.matchThreadId && !options.matchThreadId(threadId)) {
        continue;
      }
      matches.push({
        pid,
        pgid,
        ppid: Number.parseInt(parsed[3], 10),
        startTime: parsed[4].trim(),
        threadId,
        command: commandAndEnv.slice(0, 200),
      });
    }
    return matches;
  }

  let start = 0;
  const len = stdout.length;
  while (start < len) {
    let end = stdout.indexOf("\n", start);
    if (end === -1) {
      end = len;
    }
    const lineEnd = end > start && stdout.charCodeAt(end - 1) === 0x0d ? end - 1 : end;
    const rawLine = stdout.slice(start, lineEnd);
    start = end + 1;

    if (rawLine.length === 0) {
      continue;
    }
    const parsed = PS_ENV_LINE_RE.exec(rawLine);
    if (!parsed?.[1] || !parsed[2] || !parsed[3] || !parsed[4] || parsed[5] === undefined) {
      continue;
    }
    const pid = Number.parseInt(parsed[1], 10);
    const pgid = Number.parseInt(parsed[2], 10);
    const ppid = Number.parseInt(parsed[3], 10);
    const startTime = parsed[4].trim();
    const commandAndEnv = parsed[5];

    if (protectedIds.pids.has(pid) || protectedIds.pgids.has(pgid)) {
      continue;
    }

    if (
      options?.processScope !== undefined &&
      PROCESS_SCOPE_TOKEN_RE.exec(commandAndEnv)?.[1] !== options.processScope
    ) {
      continue;
    }
    const threadId = THREAD_MARKER_TOKEN_RE.exec(commandAndEnv)?.[1];
    if (!threadId) {
      continue;
    }
    if (options?.matchThreadId && !options.matchThreadId(threadId)) {
      continue;
    }
    matches.push({
      pid,
      pgid,
      ppid,
      startTime,
      threadId,
      command: commandAndEnv.slice(0, 200),
    });
  }

  return matches;
}

/**
 * Safely scans the current user's processes for `ANYPROJECTS_THREAD_ID=<id>` environment
 * markers (`ps -Eww` on macOS, `/proc/<pid>/environ` on Linux) while excluding the
 * current process, its ancestors, and its own process group.
 */
export async function scanThreadMarkerProcesses(
  options?: ScanThreadMarkersOptions,
): Promise<ThreadMarkerProcess[]> {
  if (process.platform === "win32") return [];
  if (process.platform === "darwin") {
    const markerStdout = await fetchMarkerPsStdout();
    if (markerStdout === null || !hasDarwinMarkerHit(markerStdout, options?.processScope)) {
      return [];
    }
    const protectedIds = await collectProtectedIdentities(
      options?.excludePids,
      options?.excludePgids,
    );
    return scanThreadMarkerProcessesWithProtected(protectedIds, options, markerStdout);
  }
  const [protectedIds, markerStdout] = await Promise.all([
    collectProtectedIdentities(options?.excludePids, options?.excludePgids),
    fetchMarkerPsStdout(),
  ]);
  return scanThreadMarkerProcessesWithProtected(protectedIds, options, markerStdout);
}

async function collectTaskErrors(tasks: readonly Promise<void>[]): Promise<unknown[]> {
  if (tasks.length === 0) {
    return [];
  }
  const settled = await Promise.allSettled(tasks);
  const errors: unknown[] = [];
  for (const result of settled) {
    if (result.status === "rejected") {
      errors.push(result.reason);
    }
  }
  return errors;
}

function throwIfInspectErrors(errors: readonly unknown[]): void {
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    const firstMessage = errors[0] instanceof Error ? errors[0].message : String(errors[0]);
    throw new AggregateError(
      errors,
      `Failed to inspect ${String(errors.length)} process(es) during orphan reaping: ${firstMessage}`,
    );
  }
}

async function reapDiscoveredMarkerProcesses(
  markerProcesses: readonly ThreadMarkerProcess[],
  protectedIds: { readonly pids: ReadonlySet<number>; readonly pgids: ReadonlySet<number> },
  dryRun: boolean,
  graceMs: number,
  reusableTable?: ReadonlyMap<number, OsProcessInfo> | null,
): Promise<{ readonly outcomes: ReapedMarkerOutcome[]; readonly errors: readonly unknown[] }> {
  if (markerProcesses.length === 0) {
    return { outcomes: [], errors: [] };
  }
  const markerOutcomes = new Array<ReapedMarkerOutcome>(markerProcesses.length);
  const markerKillTasks: Array<Promise<void>> = [];
  const markerErrors: unknown[] = [];
  const runInspect = createConcurrencyLimiter(MAX_PS_INSPECT_CONCURRENCY);
  // 一括 ps スナップショットは候補の絞り込み（と dryRun）に限定する。
  // シグナル送信時は PID 再利用による誤爆を防ぐため、同時実行数を制限しつつ各対象の送信直前に
  // inspectProcessDetailed で PID・PGID・開始時刻を個別に再確認する。
  const narrowingTable =
    reusableTable !== undefined
      ? reusableTable
      : dryRun && markerProcesses.length > 1
        ? await snapshotOsProcesses()
        : null;

  for (let i = 0; i < markerProcesses.length; i += 1) {
    const proc = markerProcesses[i];
    if (!proc) {
      continue;
    }
    if (protectedIds.pids.has(proc.pid) || protectedIds.pgids.has(proc.pgid)) {
      markerOutcomes[i] = { process: proc, status: "skipped", reason: "protected_self" };
      continue;
    }

    if (narrowingTable !== null) {
      const candidate = narrowingTable.get(proc.pid) ?? null;
      if (!candidate) {
        markerOutcomes[i] = { process: proc, status: "skipped", reason: "already_dead" };
        continue;
      }
      if (!verifyProcessIdentity(proc, candidate)) {
        markerOutcomes[i] = { process: proc, status: "skipped", reason: "identity_mismatch" };
        continue;
      }
      if (dryRun) {
        markerOutcomes[i] = { process: proc, status: "would_kill" };
        continue;
      }
    } else if (dryRun) {
      const inspected = await runInspect(() => inspectProcessDetailed(proc.pid));
      if (inspected.kind === "inspect_error") {
        markerErrors.push(
          new Error(
            `Failed to inspect marker PID ${String(proc.pid)} during dry-run: ${inspected.error.message}`,
            { cause: inspected.error },
          ),
        );
        continue;
      }
      if (inspected.kind === "not_found") {
        markerOutcomes[i] = { process: proc, status: "skipped", reason: "already_dead" };
        continue;
      }
      if (!verifyProcessIdentity(proc, inspected.info)) {
        markerOutcomes[i] = { process: proc, status: "skipped", reason: "identity_mismatch" };
        continue;
      }
      markerOutcomes[i] = { process: proc, status: "would_kill" };
      continue;
    }

    // Only signal the whole process group when the orphan owns its own isolated pgid.
    const ownsIsolatedGroup = proc.pgid === proc.pid && !protectedIds.pgids.has(proc.pgid);
    const outcomeIndex = i;
    markerKillTasks.push(
      (async () => {
        const live = await runInspect(() => inspectProcessDetailed(proc.pid));
        if (live.kind === "inspect_error") {
          throw new Error(
            `Failed to inspect marker PID ${String(proc.pid)} before signaling: ${live.error.message}`,
            { cause: live.error },
          );
        }
        if (live.kind === "not_found") {
          markerOutcomes[outcomeIndex] = {
            process: proc,
            status: "skipped",
            reason: "already_dead",
          };
          return;
        }
        if (!verifyProcessIdentity(proc, live.info)) {
          markerOutcomes[outcomeIndex] = {
            process: proc,
            status: "skipped",
            reason: "identity_mismatch",
          };
          return;
        }
        const signal = await killProcessTarget(
          { pid: proc.pid, pgid: proc.pgid, killGroup: ownsIsolatedGroup },
          graceMs,
        );
        markerOutcomes[outcomeIndex] = { process: proc, status: "killed", signal };
      })(),
    );
  }

  markerErrors.push(...(await collectTaskErrors(markerKillTasks)));
  return { outcomes: markerOutcomes, errors: markerErrors };
}

/**
 * Startup orphan reaper (Spec 1.3 step 2):
 * 1. Verifies each recorded `(pid, pgid, start_time)` row against the OS process table
 *    before killing the orphan process group (preventing PID-reuse mis-kills).
 * 2. 別の pgid に移った子孫は、指定された所有者またはスレッドの範囲内で回収する。
 */
export async function reapOrphanProcesses(options?: ReapOptions): Promise<ReapReport> {
  const graceMs = options?.graceMs ?? DEFAULT_SHIM_GRACE_MS;
  const dryRun = options?.dryRun ?? false;
  const recorded = options?.recorded ?? [];
  const scanMarkers =
    process.platform !== "win32" &&
    options?.scanThreadMarkers !== false &&
    Boolean(options?.processScope || options?.matchThreadId);

  if (recorded.length === 0 && !scanMarkers) {
    return { recorded: [], markers: [] };
  }

  // On macOS with no recorded processes, avoid spawning `ps -ax` unless the marker scan
  // actually finds a candidate carrying the thread/scope marker (99% of clean startups).
  if (recorded.length === 0 && scanMarkers && process.platform === "darwin") {
    const markerStdout = await fetchMarkerPsStdout();
    if (markerStdout === null || !hasDarwinMarkerHit(markerStdout, options?.processScope)) {
      return { recorded: [], markers: [] };
    }
    const freshTable = await snapshotOsProcesses();
    const protectedIds = await collectProtectedIdentities(
      options?.excludePids,
      options?.excludePgids,
      freshTable,
    );
    const markerProcesses = await scanThreadMarkerProcessesWithProtected(
      protectedIds,
      options,
      markerStdout,
    );
    const markerResult = await reapDiscoveredMarkerProcesses(
      markerProcesses,
      protectedIds,
      dryRun,
      graceMs,
      freshTable,
    );
    throwIfInspectErrors(markerResult.errors);
    return { recorded: [], markers: markerResult.outcomes };
  }

  // When no recorded kills can mutate the live process table before marker scanning (empty recorded
  // list or dryRun), fetch the OS process snapshot and marker scan concurrently in one round-trip.
  const canPrefetchMarkers = scanMarkers && (recorded.length === 0 || dryRun);
  const [processTable, prefetchedMarkerStdout] = canPrefetchMarkers
    ? await Promise.all([snapshotOsProcesses(), fetchMarkerPsStdout()])
    : [await snapshotOsProcesses(), undefined];

  const protectedIds = await collectProtectedIdentities(
    options?.excludePids,
    options?.excludePgids,
    processTable,
  );

  const recordedOutcomes = new Array<ReapedRecordOutcome>(recorded.length);
  const recordedKillTasks: Array<Promise<void>> = [];
  const inspectErrors: unknown[] = [];
  const runRecordedInspect = createConcurrencyLimiter(MAX_PS_INSPECT_CONCURRENCY);

  for (let i = 0; i < recorded.length; i += 1) {
    const record = recorded[i];
    if (!record) {
      continue;
    }
    if (
      !Number.isInteger(record.pid) ||
      record.pid <= 1 ||
      !Number.isInteger(record.pgid) ||
      record.pgid <= 1 ||
      normalizeStartTime(record.startTime).length === 0
    ) {
      recordedOutcomes[i] = { record, status: "skipped", reason: "invalid_record" };
      continue;
    }

    if (protectedIds.pids.has(record.pid) || protectedIds.pgids.has(record.pgid)) {
      recordedOutcomes[i] = { record, status: "skipped", reason: "protected_self" };
      continue;
    }

    if (processTable !== null) {
      const candidate = processTable.get(record.pid) ?? null;
      if (!candidate) {
        recordedOutcomes[i] = { record, status: "skipped", reason: "not_found" };
        continue;
      }
      if (!verifyProcessIdentity(record, candidate)) {
        recordedOutcomes[i] = { record, status: "skipped", reason: "identity_mismatch" };
        continue;
      }
      if (dryRun) {
        recordedOutcomes[i] = { record, status: "would_kill" };
        continue;
      }
    } else if (dryRun) {
      const inspected = await runRecordedInspect(() => inspectProcessDetailed(record.pid));
      if (inspected.kind === "inspect_error") {
        inspectErrors.push(
          new Error(
            `Failed to inspect recorded PID ${String(record.pid)} during dry-run: ${inspected.error.message}`,
            { cause: inspected.error },
          ),
        );
        continue;
      }
      if (inspected.kind === "not_found") {
        recordedOutcomes[i] = { record, status: "skipped", reason: "not_found" };
        continue;
      }
      if (!verifyProcessIdentity(record, inspected.info)) {
        recordedOutcomes[i] = { record, status: "skipped", reason: "identity_mismatch" };
        continue;
      }
      recordedOutcomes[i] = { record, status: "would_kill" };
      continue;
    }

    const outcomeIndex = i;
    recordedKillTasks.push(
      (async () => {
        const live = await runRecordedInspect(() => inspectProcessDetailed(record.pid));
        if (live.kind === "inspect_error") {
          throw new Error(
            `Failed to inspect recorded PID ${String(record.pid)} before signaling: ${live.error.message}`,
            { cause: live.error },
          );
        }
        if (live.kind === "not_found") {
          recordedOutcomes[outcomeIndex] = { record, status: "skipped", reason: "not_found" };
          return;
        }
        if (!verifyProcessIdentity(record, live.info)) {
          recordedOutcomes[outcomeIndex] = {
            record,
            status: "skipped",
            reason: "identity_mismatch",
          };
          return;
        }
        if (process.platform === "win32") {
          try {
            await runRecordedInspect(() =>
              execFileAsync(
                resolveProcessShimPath(),
                ["--kill-verified", String(record.pid), live.info.startTime],
                { windowsHide: true },
              ),
            );
            recordedOutcomes[outcomeIndex] = { record, status: "killed", signal: "SIGKILL" };
          } catch (error) {
            const code = (error as { code?: unknown }).code;
            if (code !== 3 && code !== 4) throw error;
            recordedOutcomes[outcomeIndex] = {
              record,
              status: "skipped",
              reason: code === 3 ? "not_found" : "identity_mismatch",
            };
          }
          return;
        }
        const signal = await killProcessTarget(
          { pid: record.pid, pgid: record.pgid, killGroup: true },
          graceMs,
        );
        recordedOutcomes[outcomeIndex] = { record, status: "killed", signal };
      })(),
    );
  }

  inspectErrors.push(...(await collectTaskErrors(recordedKillTasks)));

  let markerOutcomes: ReapedMarkerOutcome[] = [];
  if (scanMarkers) {
    const markerProcesses = await scanThreadMarkerProcessesWithProtected(
      protectedIds,
      options,
      prefetchedMarkerStdout,
    );
    const markerResult = await reapDiscoveredMarkerProcesses(
      markerProcesses,
      protectedIds,
      dryRun,
      graceMs,
    );
    markerOutcomes = markerResult.outcomes;
    inspectErrors.push(...markerResult.errors);
  }

  throwIfInspectErrors(inspectErrors);

  return {
    recorded: recordedOutcomes,
    markers: markerOutcomes,
  };
}
