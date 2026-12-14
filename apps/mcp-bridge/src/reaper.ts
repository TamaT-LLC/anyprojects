import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { DEFAULT_SHIM_GRACE_MS, PROCESS_SCOPE_ENV, THREAD_MARKER_ENV } from "./shim.js";

const execFileAsync = promisify(execFile);

const PS_MAX_BUFFER = 32 * 1024 * 1024;
const KILL_POLL_INTERVAL_MS = 25;
const MAX_ANCESTOR_HOPS = 64;

const PS_INFO_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/;

const PS_ENV_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

const THREAD_MARKER_TOKEN_RE = new RegExp(
  `(?:^|\\s)${THREAD_MARKER_ENV}=([A-Za-z0-9_.:-]{1,128})(?=\\s|$)`,
);
const THREAD_MARKER_VALUE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const THREAD_MARKER_ENV_PREFIX = `${THREAD_MARKER_ENV}=`;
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

/**
 * Inspects a single PID via `ps` (`LC_ALL=C`) to obtain its current `(pid, pgid, ppid, startTime)`.
 */
export async function inspectProcess(pid: number): Promise<OsProcessInfo | null> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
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
      return null;
    }
    const match = PS_INFO_LINE_RE.exec(firstLine);
    if (!match?.[1] || !match[2] || !match[3] || !match[4]) {
      return null;
    }
    return {
      pid: Number.parseInt(match[1], 10),
      pgid: Number.parseInt(match[2], 10),
      ppid: Number.parseInt(match[3], 10),
      startTime: match[4].trim(),
    };
  } catch {
    return null;
  }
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

async function collectProtectedIdentities(
  excludePids?: readonly number[],
  excludePgids?: readonly number[],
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

  let cursor = process.pid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cursor > 1; hop++) {
    const info = await inspectProcess(cursor);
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
  while (Date.now() < deadline) {
    const alive =
      isTargetAlive(target.pid, target.pgid, target.killGroup) ||
      (target.killGroup && isTargetAlive(target.pid, target.pgid, false));
    if (!alive) {
      return "SIGTERM";
    }
    await delay(Math.min(KILL_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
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
  // Brief yield so kernel reaps killed processes before returning.
  await delay(KILL_POLL_INTERVAL_MS);
  return "SIGKILL";
}

async function readProcEnvironThreadId(
  pid: number,
  processScope?: string,
): Promise<string | undefined> {
  try {
    const raw = await readFile(`/proc/${pid}/environ`, "utf8");
    const entries = raw.split("\0");
    if (processScope !== undefined && !entries.includes(`${PROCESS_SCOPE_ENV}=${processScope}`)) {
      return undefined;
    }
    for (const entry of entries) {
      if (!entry.startsWith(THREAD_MARKER_ENV_PREFIX)) {
        continue;
      }
      const value = entry.slice(THREAD_MARKER_ENV_PREFIX.length);
      if (THREAD_MARKER_VALUE_RE.test(value)) {
        return value;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Safely scans the current user's processes for `ANYPROJECTS_THREAD_ID=<id>` environment
 * markers (`ps -Eww` on macOS, `/proc/<pid>/environ` on Linux) while excluding the
 * current process, its ancestors, and its own process group.
 */
export async function scanThreadMarkerProcesses(
  options?: ScanThreadMarkersOptions,
): Promise<ThreadMarkerProcess[]> {
  const protectedIds = await collectProtectedIdentities(
    options?.excludePids,
    options?.excludePgids,
  );

  const uid = typeof process.getuid === "function" ? String(process.getuid()) : undefined;
  const isDarwin = process.platform === "darwin";
  const psArgs = isDarwin
    ? [
        ...(uid !== undefined ? ["-u", uid] : ["-e"]),
        "-Eww",
        "-o",
        "pid=,pgid=,ppid=,lstart=,command=",
      ]
    : ["-e", "-o", "pid=,pgid=,ppid=,lstart=,command="];

  let stdout: string;
  try {
    const result = await execFileAsync("ps", psArgs, {
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf8",
      maxBuffer: PS_MAX_BUFFER,
    });
    stdout = result.stdout;
  } catch {
    return [];
  }

  const matches: ThreadMarkerProcess[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (isDarwin && !rawLine.includes(THREAD_MARKER_ENV_PREFIX)) {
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

    let threadId: string | undefined;
    if (process.platform === "linux") {
      // コマンドライン引数を環境変数として扱わない。
      threadId = await readProcEnvironThreadId(pid, options?.processScope);
    } else {
      if (
        options?.processScope !== undefined &&
        PROCESS_SCOPE_TOKEN_RE.exec(commandAndEnv)?.[1] !== options.processScope
      ) {
        continue;
      }
      threadId = THREAD_MARKER_TOKEN_RE.exec(commandAndEnv)?.[1];
    }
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
 * Startup orphan reaper (Spec 1.3 step 2):
 * 1. Verifies each recorded `(pid, pgid, start_time)` row against the OS process table
 *    via `ps` before killing the orphan process group (preventing PID-reuse mis-kills).
 * 2. 別の pgid に移った子孫は、指定された所有者またはスレッドの範囲内で回収する。
 */
export async function reapOrphanProcesses(options?: ReapOptions): Promise<ReapReport> {
  const graceMs = options?.graceMs ?? DEFAULT_SHIM_GRACE_MS;
  const dryRun = options?.dryRun ?? false;
  const protectedIds = await collectProtectedIdentities(
    options?.excludePids,
    options?.excludePgids,
  );

  const recordedOutcomes: ReapedRecordOutcome[] = [];
  const recorded = options?.recorded ?? [];

  for (const record of recorded) {
    if (
      !Number.isInteger(record.pid) ||
      record.pid <= 1 ||
      !Number.isInteger(record.pgid) ||
      record.pgid <= 1 ||
      normalizeStartTime(record.startTime).length === 0
    ) {
      recordedOutcomes.push({ record, status: "skipped", reason: "invalid_record" });
      continue;
    }

    if (protectedIds.pids.has(record.pid) || protectedIds.pgids.has(record.pgid)) {
      recordedOutcomes.push({ record, status: "skipped", reason: "protected_self" });
      continue;
    }

    const actual = await inspectProcess(record.pid);
    if (!actual) {
      recordedOutcomes.push({ record, status: "skipped", reason: "not_found" });
      continue;
    }

    if (!verifyProcessIdentity(record, actual)) {
      recordedOutcomes.push({ record, status: "skipped", reason: "identity_mismatch" });
      continue;
    }

    if (dryRun) {
      recordedOutcomes.push({ record, status: "would_kill" });
      continue;
    }

    const signal = await killProcessTarget(
      { pid: record.pid, pgid: record.pgid, killGroup: true },
      graceMs,
    );
    recordedOutcomes.push({ record, status: "killed", signal });
  }

  const markerOutcomes: ReapedMarkerOutcome[] = [];
  if (options?.scanThreadMarkers !== false && (options?.processScope || options?.matchThreadId)) {
    const markerProcesses = await scanThreadMarkerProcesses(options);

    for (const proc of markerProcesses) {
      if (protectedIds.pids.has(proc.pid) || protectedIds.pgids.has(proc.pgid)) {
        markerOutcomes.push({ process: proc, status: "skipped", reason: "protected_self" });
        continue;
      }

      // 先行する回収の完了を待つ間に PID が再利用される場合がある。
      const actual = await inspectProcess(proc.pid);
      if (!actual) {
        markerOutcomes.push({ process: proc, status: "skipped", reason: "already_dead" });
        continue;
      }
      if (!verifyProcessIdentity(proc, actual)) {
        markerOutcomes.push({ process: proc, status: "skipped", reason: "identity_mismatch" });
        continue;
      }

      if (dryRun) {
        markerOutcomes.push({ process: proc, status: "would_kill" });
        continue;
      }

      // Only signal the whole process group when the orphan owns its own isolated pgid.
      const ownsIsolatedGroup = proc.pgid === proc.pid && !protectedIds.pgids.has(proc.pgid);
      const signal = await killProcessTarget(
        { pid: proc.pid, pgid: proc.pgid, killGroup: ownsIsolatedGroup },
        graceMs,
      );
      markerOutcomes.push({ process: proc, status: "killed", signal });
    }
  }

  return {
    recorded: recordedOutcomes,
    markers: markerOutcomes,
  };
}
