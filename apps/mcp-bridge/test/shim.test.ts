import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireFileLock,
  FileLockBusyError,
  inspectProcess,
  PROCESS_SCOPE_ENV,
  reapOrphanProcesses,
  resolveProcessShimPath,
  spawnWithShim,
  THREAD_MARKER_ENV,
  tryAcquireFileLock,
  verifyProcessIdentity,
} from "../src/index.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidDead(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

async function readFirstJsonLine<T>(stream: NodeJS.ReadableStream, timeoutMs = 5_000): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for JSON line (received: ${JSON.stringify(buf)})`));
    }, timeoutMs);

    const onData = (chunk: Buffer | string): void => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        cleanup();
        try {
          resolve(JSON.parse(line) as T);
        } catch (err) {
          reject(new Error(`Failed to parse JSON line "${line}": ${String(err)}`));
        }
      }
    };

    const onEnd = (): void => {
      cleanup();
      reject(new Error(`Stream ended before JSON line arrived (received: ${JSON.stringify(buf)})`));
    };

    const cleanup = (): void => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
    };

    stream.on("data", onData);
    stream.on("end", onEnd);
  });
}

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const posix = it.skipIf(process.platform === "win32");

describe("native process-shim", () => {
  posix("setsid で pgid を隔離し、スレッド ID と標準入出力を渡す", async () => {
    const threadId = `thr_stdio_${Date.now()}`;
    const script = `
      process.stderr.write("diag-stderr\\n");
      process.stdin.setEncoding("utf8");
      let input = "";
      process.stdin.on("data", (c) => {
        input += c;
        if (input.includes("\\n")) {
          const msg = JSON.parse(input.trim());
          process.stdout.write(JSON.stringify({
            echo: msg,
            pid: process.pid,
            threadId: process.env.ANYPROJECTS_THREAD_ID
          }) + "\\n");
          process.exit(0);
        }
      });
    `;

    const shimmed = spawnWithShim({
      command: process.execPath,
      args: ["-e", script],
      threadId,
    });

    let stderrText = "";
    shimmed.child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });

    try {
      expect(shimmed.pid).toBeGreaterThan(1);
      expect(shimmed.pgid).toBe(shimmed.pid);
      expect(shimmed.startTime.length).toBeGreaterThan(0);

      const payload = { jsonrpc: "2.0", id: 1, method: "initialize" };
      shimmed.child.stdin.write(`${JSON.stringify(payload)}\n`);

      const reply = await readFirstJsonLine<{
        echo: typeof payload;
        pid: number;
        threadId: string;
      }>(shimmed.child.stdout);

      expect(reply.echo).toEqual(payload);
      expect(reply.threadId).toBe(threadId);

      const exit = await shimmed.exited;
      expect(exit.code).toBe(0);
      expect(stderrText).toContain("diag-stderr");
    } finally {
      await shimmed.stop(1_000);
    }
  });

  posix("FD_CLOEXEC で子と孫への fd 3 の継承を防ぐ", async () => {
    const threadId = `thr_cloexec_${Date.now()}`;
    const shimmed = spawnWithShim({
      command: "/bin/sh",
      args: [
        "-c",
        [
          "child_fd3=$([ -e /dev/fd/3 ] && echo open || echo closed)",
          'gc_fd3=$(/bin/sh -c "[ -e /dev/fd/3 ] && echo open || echo closed")',
          'printf \'{"childFd3":"%s","grandchildFd3":"%s"}\\n\' "$child_fd3" "$gc_fd3"',
        ].join("; "),
      ],
      threadId,
    });

    try {
      const result = await readFirstJsonLine<{ childFd3: string; grandchildFd3: string }>(
        shimmed.child.stdout,
      );
      expect(result).toEqual({ childFd3: "closed", grandchildFd3: "closed" });
      const exit = await shimmed.exited;
      expect(exit.code).toBe(0);
    } finally {
      await shimmed.stop(1_000);
    }
  });

  it.runIf(process.platform === "linux")(
    "短い stop 指定でも SIGTERM は1回だけ送り、猶予後に 137 で終了する",
    async () => {
      const log = path.join(createTempDir("ap-term-"), "signals");
      const child = `
      const {appendFileSync} = require("node:fs");
      process.on("SIGTERM",()=>appendFileSync(${JSON.stringify(log)},"T"));
      setInterval(()=>{},1000);
      console.log(process.pid);
    `;
      const shim = spawnWithShim({
        command: process.execPath,
        args: ["-e", child],
        threadId: "test-term",
        graceMs: 250,
      });
      try {
        const pid = await readFirstJsonLine<number>(shim.child.stdout);
        const started = Date.now();
        const exit = await shim.stop(50);
        const elapsed = Date.now() - started;
        expect(exit).toEqual({ code: 137, signal: null });
        expect(elapsed).toBeGreaterThanOrEqual(230);
        expect(elapsed).toBeLessThan(1500);
        expect(readFileSync(log, "utf8")).toBe("T");
        expect(isPidAlive(pid)).toBe(false);
      } finally {
        await shim.stop();
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "setsid と二重 fork 後の養子を、生存中と lifeline 終了時に回収する",
    async () => {
      const log = path.join(createTempDir("ap-escaped-"), "signals");
      const worker = `
      const {appendFileSync} = require("node:fs");
      process.on("SIGTERM", () => appendFileSync(${JSON.stringify(log)}, "T"));
      setInterval(() => {}, 1000);
      console.log(JSON.stringify({pid: process.pid}));
    `;
      const intermediate = `
      const {spawn} = require("node:child_process");
      spawn(process.execPath, ["-e", ${JSON.stringify(worker)}], {stdio:"inherit"}).unref();
    `;
      const parent = `
      const {spawn} = require("node:child_process");
      spawn(process.execPath, ["-e", ${JSON.stringify(intermediate)}], {detached:true,stdio:"inherit"});
      setInterval(() => {}, 1000);
    `;
      const shim = spawnWithShim({
        command: process.execPath,
        args: ["-e", parent],
        threadId: "test-subreaper",
        graceMs: 150,
      });
      try {
        const { pid } = await readFirstJsonLine<{ pid: number }>(shim.child.stdout);
        await vi.waitFor(async () => {
          const info = await inspectProcess(pid);
          expect(info?.ppid).toBe(shim.pid);
          expect(info?.pgid).not.toBe(shim.pgid);
        });
        shim.closeLifeline();
        expect((await shim.exited).code).toBe(137);
        expect(readFileSync(log, "utf8")).toBe("T");
        expect(isPidAlive(pid)).toBe(false);
      } finally {
        await shim.stop(1000);
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "実行中に終了した養子を回収し、直接の子の終了コードを保つ",
    async () => {
      const intermediate = `
      const grandchild = require("node:child_process").spawn(process.execPath, ["-e","setTimeout(()=>process.exit(9),150)"],{stdio:"ignore"});
      console.log(grandchild.pid);
      grandchild.unref();
    `;
      const parent = `
      require("node:child_process").spawn(process.execPath, ["-e",${JSON.stringify(intermediate)}],{detached:true,stdio:["ignore","inherit","inherit"]});
      process.stdin.on("data",()=>process.exit(7));
    `;
      const shim = spawnWithShim({
        command: process.execPath,
        args: ["-e", parent],
        threadId: "test-zombie",
      });
      try {
        const pid = await readFirstJsonLine<number>(shim.child.stdout);
        expect(await waitForPidDead(pid)).toBe(true);
        expect(isPidAlive(shim.pid)).toBe(true);
        shim.child.stdin.write("exit");
        expect((await shim.exited).code).toBe(7);
      } finally {
        await shim.stop(1000);
      }
    },
  );

  it("kills child and grandchild cleanly when lifeline pipe is closed", async () => {
    const threadId = `thr_lifeline_close_${Date.now()}`;
    const childScript = `
      const { spawn } = require("node:child_process");
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      process.stdout.write(JSON.stringify({ childPid: process.pid, grandchildPid: gc.pid }) + "\\n");
      setInterval(() => {}, 1000);
    `;

    const shimmed = spawnWithShim({
      command: process.execPath,
      args: ["-e", childScript],
      threadId,
      graceMs: 1_000,
    });

    let childPid = 0;
    let grandchildPid = 0;

    try {
      const info = await readFirstJsonLine<{ childPid: number; grandchildPid: number }>(
        shimmed.child.stdout,
      );
      childPid = info.childPid;
      grandchildPid = info.grandchildPid;

      expect(isPidAlive(childPid)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      const gcOsInfo = await inspectProcess(grandchildPid);
      if (process.platform === "win32") expect(gcOsInfo?.startTime).toMatch(/^win32:\d+$/);
      else expect(gcOsInfo?.pgid).toBe(shimmed.pgid);

      shimmed.closeLifeline();

      const exit = await shimmed.exited;
      expect(exit).toBeDefined();
      expect(await waitForPidDead(childPid)).toBe(true);
      expect(await waitForPidDead(grandchildPid)).toBe(true);
    } finally {
      await shimmed.stop(1_000);
      for (const pid of [grandchildPid, childPid]) {
        if (pid > 1 && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
  });

  it("kills child and grandchild when middle parent process is SIGKILLed abruptly", async () => {
    const shimPath = resolveProcessShimPath();
    const threadId = `thr_sigkill_parent_${Date.now()}`;

    const middleRunnerScript = `
      const { spawn } = require("node:child_process");
      const shimPath = process.argv[1];
      const threadId = process.argv[2];
      const childScript = [
        'const { spawn } = require("node:child_process");',
        'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'process.stdout.write(JSON.stringify({ childPid: process.pid, grandchildPid: gc.pid }) + "\\\\n");',
        'setInterval(() => {}, 1000);'
      ].join("\\n");
      const shim = spawn(shimPath, ["--lifeline-fd", "3", "--grace-ms", "1000", "--", process.execPath, "-e", childScript], {
        env: { ...process.env, ANYPROJECTS_THREAD_ID: threadId },
        stdio: ["pipe", "pipe", "pipe", "pipe"]
      });
      let buf = "";
      shim.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        const nl = buf.indexOf("\\n");
        if (nl !== -1) {
          const parsed = JSON.parse(buf.slice(0, nl));
          process.stdout.write(JSON.stringify({
            shimPid: shim.pid,
            childPid: parsed.childPid,
            grandchildPid: parsed.grandchildPid
          }) + "\\n");
        }
      });
      setInterval(() => {}, 1000);
    `;

    const middle = spawn(process.execPath, ["-e", middleRunnerScript, shimPath, threadId], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let shimPid = 0;
    let childPid = 0;
    let grandchildPid = 0;

    try {
      const pids = await readFirstJsonLine<{
        shimPid: number;
        childPid: number;
        grandchildPid: number;
      }>(middle.stdout);
      shimPid = pids.shimPid;
      childPid = pids.childPid;
      grandchildPid = pids.grandchildPid;

      expect(isPidAlive(shimPid)).toBe(true);
      expect(isPidAlive(childPid)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      // Abruptly SIGKILL the middle runner without allowing any graceful shutdown code to run.
      middle.kill("SIGKILL");
      await new Promise<void>((resolve) => middle.once("exit", () => resolve()));

      expect(await waitForPidDead(shimPid)).toBe(true);
      expect(await waitForPidDead(childPid)).toBe(true);
      expect(await waitForPidDead(grandchildPid)).toBe(true);
    } finally {
      try {
        middle.kill("SIGKILL");
      } catch {
        // ignore
      }
      for (const pid of [grandchildPid, childPid, shimPid]) {
        if (pid > 1 && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
  });

  posix("escalates to SIGKILL after graceMs when a grandchild ignores SIGTERM", async () => {
    const threadId = `thr_sigkill_escalate_${Date.now()}`;
    const stubbornGrandchild = `
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    `;
    const childScript = `
      const { spawn } = require("node:child_process");
      const gc = spawn(process.execPath, ["-e", ${JSON.stringify(stubbornGrandchild)}], { stdio: "ignore" });
      process.stdout.write(JSON.stringify({ childPid: process.pid, grandchildPid: gc.pid }) + "\\n");
      setInterval(() => {}, 1000);
    `;

    const shimmed = spawnWithShim({
      command: process.execPath,
      args: ["-e", childScript],
      threadId,
      graceMs: 350,
    });

    let childPid = 0;
    let grandchildPid = 0;

    try {
      const info = await readFirstJsonLine<{ childPid: number; grandchildPid: number }>(
        shimmed.child.stdout,
      );
      childPid = info.childPid;
      grandchildPid = info.grandchildPid;

      // Give grandchild a moment to install its SIGTERM ignore handler.
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(isPidAlive(grandchildPid)).toBe(true);

      const t0 = Date.now();
      shimmed.closeLifeline();
      await shimmed.exited;
      const elapsed = Date.now() - t0;

      // Should have waited roughly graceMs before escalating to SIGKILL.
      expect(elapsed).toBeGreaterThanOrEqual(250);
      expect(await waitForPidDead(childPid)).toBe(true);
      expect(await waitForPidDead(grandchildPid)).toBe(true);
    } finally {
      await shimmed.stop(1_000);
      for (const pid of [grandchildPid, childPid]) {
        if (pid > 1 && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
  });
});

describe("native flock mutual exclusion", () => {
  it("enforces LOCK_EX | LOCK_NB mutual exclusion and releases cleanly on release()", async () => {
    const dir = createTempDir("anyprojects-flock-");
    const lockPath = path.join(dir, "server.lock");

    const lock1 = await acquireFileLock(lockPath);
    try {
      await expect(acquireFileLock(lockPath)).rejects.toBeInstanceOf(FileLockBusyError);
      expect(await tryAcquireFileLock(lockPath)).toBeNull();
    } finally {
      await lock1.release();
    }
    expect(lock1.released).toBe(true);

    const lock2 = await acquireFileLock(lockPath);
    try {
      expect(lock2.released).toBe(false);
    } finally {
      await lock2.release();
    }
  });

  it("automatically releases lock with no stale lock when owning process is SIGKILLed", async () => {
    const dir = createTempDir("anyprojects-flock-crash-");
    const lockPath = path.join(dir, "server.lock");
    const shimPath = resolveProcessShimPath();

    // External process acquires flock via process-shim --flock and stays alive until SIGKILLed.
    const holderScript = `
      const { spawn } = require("node:child_process");
      const shimPath = process.argv[1];
      const lockPath = process.argv[2];
      const helper = spawn(shimPath, ["--flock", lockPath, "--owner-pid", String(process.pid)], {
        stdio: ["pipe", "pipe", "pipe"]
      });
      let out = "";
      helper.stdout.on("data", (d) => {
        out += d.toString("utf8");
        if (out.includes("ACQUIRED\\n")) {
          process.stdout.write(JSON.stringify({ ownerPid: process.pid, helperPid: helper.pid }) + "\\n");
        }
      });
      setInterval(() => {}, 1000);
    `;

    const owner = spawn(process.execPath, ["-e", holderScript, shimPath, lockPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let helperPid = 0;
    try {
      const info = await readFirstJsonLine<{ ownerPid: number; helperPid: number }>(owner.stdout);
      helperPid = info.helperPid;

      // While external owner is alive, lock must be busy.
      expect(await tryAcquireFileLock(lockPath)).toBeNull();

      // Simulate abrupt crash via SIGKILL on the owning process.
      owner.kill("SIGKILL");
      await new Promise<void>((resolve) => owner.once("exit", () => resolve()));
      expect(await waitForPidDead(helperPid)).toBe(true);

      // New instance must acquire the lock immediately without stale-lock failure.
      const reacquired = await acquireFileLock(lockPath);
      await reacquired.release();
    } finally {
      try {
        owner.kill("SIGKILL");
      } catch {
        // ignore
      }
      if (helperPid > 1 && isPidAlive(helperPid)) {
        try {
          process.kill(helperPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });
});

describe("startup orphan reaper", () => {
  it("refuses to kill when start_time mismatches (PID reuse guard) and kills when (pid, pgid, start_time) matches", async () => {
    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });

    const pid = orphan.pid;
    expect(pid).toBeDefined();
    if (pid === undefined) {
      throw new Error("Expected orphan pid");
    }

    try {
      const liveInfo = await inspectProcess(pid);
      expect(liveInfo).not.toBeNull();
      if (!liveInfo) {
        throw new Error("Expected inspectProcess to return info");
      }

      // 1. Wrong start_time must NOT kill the process (PID reuse protection).
      const mismatchedRecord = {
        pid: liveInfo.pid,
        pgid: liveInfo.pgid,
        startTime: "Mon Jan  1 00:00:00 2020",
      };
      expect(verifyProcessIdentity(mismatchedRecord, liveInfo)).toBe(false);

      const mismatchReport = await reapOrphanProcesses({
        recorded: [mismatchedRecord],
        scanThreadMarkers: false,
        graceMs: 300,
      });
      expect(mismatchReport.recorded[0]).toMatchObject({
        status: "skipped",
        reason: "identity_mismatch",
      });
      expect(isPidAlive(pid)).toBe(true);

      // 2. Exact (pid, pgid, start_time) match must kill the orphan process group.
      const matchedRecord = {
        pid: liveInfo.pid,
        pgid: liveInfo.pgid,
        startTime: liveInfo.startTime,
      };
      expect(verifyProcessIdentity(matchedRecord, liveInfo)).toBe(true);

      const matchReport = await reapOrphanProcesses({
        recorded: [matchedRecord],
        scanThreadMarkers: false,
        graceMs: 500,
      });
      expect(matchReport.recorded[0]).toMatchObject({
        status: "killed",
      });
      expect(await waitForPidDead(pid)).toBe(true);
    } finally {
      if (isPidAlive(pid)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });

  posix("マーカーでグループ外の孤児を見つけて停止する", async () => {
    const uniqueThreadId = `thr_reaper_marker_${process.pid}_${Date.now()}`;
    const escapedOrphan = spawn(
      process.execPath,
      ["-e", "process.stdin.resume(); console.log(process.pid)"],
      {
        detached: true,
        env: {
          ...process.env,
          [THREAD_MARKER_ENV]: uniqueThreadId,
          [PROCESS_SCOPE_ENV]: undefined,
        },
      },
    );

    const pid = escapedOrphan.pid;
    expect(pid).toBeDefined();
    if (pid === undefined) {
      throw new Error("Expected escaped orphan pid");
    }

    try {
      expect(await readFirstJsonLine<number>(escapedOrphan.stdout)).toBe(pid);
      expect(isPidAlive(pid)).toBe(true);

      // 所有者を特定できない旧形式のマーカーをデーモン起動時に回収しない。
      const scoped = await reapOrphanProcesses({
        processScope: "another-daemon",
        matchThreadId: (id) => id === uniqueThreadId,
        dryRun: true,
      });
      expect(scoped.markers).toEqual([]);
      const unfiltered = await reapOrphanProcesses({ scanThreadMarkers: true, dryRun: true });
      expect(unfiltered.markers).toEqual([]);

      const report = await reapOrphanProcesses({
        recorded: [],
        scanThreadMarkers: true,
        matchThreadId: (id) => id === uniqueThreadId,
        graceMs: 500,
      });

      expect(report.markers.some((m) => m.process.pid === pid && m.status === "killed")).toBe(true);
      expect(await waitForPidDead(pid)).toBe(true);
    } finally {
      if (isPidAlive(pid)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  });

  posix("走査不要なら即座に戻り、対象スコープだけを回収する", async () => {
    const emptyReport = await reapOrphanProcesses({
      recorded: [],
      scanThreadMarkers: false,
    });
    expect(emptyReport).toEqual({ recorded: [], markers: [] });

    const scopeBase = `scope_reaper_${process.pid}_${Date.now()}`;
    const targetScope = `${scopeBase}_a`;
    const prefixCollisionScope = `${scopeBase}_a_extra`;
    const targetThread = `thr_target_${Date.now()}`;
    const otherThread = `thr_other_${Date.now()}`;

    const targetChild = spawn(
      process.execPath,
      ["-e", "process.stdin.resume(); console.log(process.pid)"],
      {
        detached: true,
        env: {
          ...process.env,
          [THREAD_MARKER_ENV]: targetThread,
          [PROCESS_SCOPE_ENV]: targetScope,
        },
      },
    );
    const otherChild = spawn(
      process.execPath,
      ["-e", "process.stdin.resume(); console.log(process.pid)"],
      {
        detached: true,
        env: {
          ...process.env,
          [THREAD_MARKER_ENV]: otherThread,
          [PROCESS_SCOPE_ENV]: prefixCollisionScope,
        },
      },
    );

    const targetPid = targetChild.pid ?? 0;
    const otherPid = otherChild.pid ?? 0;
    try {
      expect(await readFirstJsonLine<number>(targetChild.stdout)).toBe(targetPid);
      expect(await readFirstJsonLine<number>(otherChild.stdout)).toBe(otherPid);

      const report = await reapOrphanProcesses({
        recorded: [],
        scanThreadMarkers: true,
        processScope: targetScope,
        graceMs: 500,
      });
      expect(report.markers.map((m) => m.process.pid)).toEqual([targetPid]);
      expect(report.markers[0]?.status).toBe("killed");
      expect(await waitForPidDead(targetPid)).toBe(true);
      expect(isPidAlive(otherPid)).toBe(true);
    } finally {
      for (const pid of [targetPid, otherPid]) {
        if (pid > 1 && isPidAlive(pid)) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
  });

  const test = it.skipIf(process.platform === "linux" || process.platform === "win32");
  test("re-verifies PID, PGID, and startTime via inspectProcess immediately before signaling on both recorded and marker paths", async () => {
    vi.resetModules();
    const perPidChecks: string[] = [];
    const targetPid = 99991;
    const markerPid = 99992;
    const oldStart = "Mon Jan  1 00:00:00 2026";
    const reusedStart = "Tue Jan  2 12:34:56 2026";
    const scope = "scope_pid_reuse_check";

    vi.doMock("node:child_process", async () => {
      const actual =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const { promisify } = await import("node:util");
      const handlePs = (args: readonly string[]): { stdout: string; stderr: string } => {
        if (args[0] === "-p") {
          const inspectedPid = args[1] ?? "";
          perPidChecks.push(inspectedPid);
          if (inspectedPid === String(targetPid)) {
            return { stdout: `  ${targetPid} ${targetPid} 1 ${reusedStart}\n`, stderr: "" };
          }
          if (inspectedPid === String(markerPid)) {
            return { stdout: `  ${markerPid} ${markerPid} 1 ${reusedStart}\n`, stderr: "" };
          }
          return { stdout: "", stderr: "" };
        }
        const isMarkerPs = args.some((a) => a.includes("command="));
        if (isMarkerPs) {
          return {
            stdout: `  ${markerPid} ${markerPid} 1 ${oldStart} node worker.js ${PROCESS_SCOPE_ENV}=${scope} ${THREAD_MARKER_ENV}=thr_reuse\n`,
            stderr: "",
          };
        }
        // Bulk OS process table snapshot still contains the stale pre-reuse start time.
        return {
          stdout: [
            `  ${process.pid} ${process.pid} ${process.ppid} ${oldStart}`,
            `  ${targetPid} ${targetPid} 1 ${oldStart}`,
            `  ${markerPid} ${markerPid} 1 ${oldStart}`,
          ].join("\n"),
          stderr: "",
        };
      };
      const mockExecFile = Object.assign(
        (
          file: string,
          args: readonly string[],
          optionsOrCb: unknown,
          maybeCb?: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          const cb = typeof optionsOrCb === "function" ? (optionsOrCb as typeof maybeCb) : maybeCb;
          if (file === "ps" && Array.isArray(args)) {
            const res = handlePs(args);
            cb?.(null, res.stdout, res.stderr);
            return;
          }
          return (actual.execFile as (...a: unknown[]) => unknown)(
            file,
            args,
            optionsOrCb,
            maybeCb,
          );
        },
        {
          [promisify.custom]: async (file: string, args: readonly string[], options?: unknown) => {
            if (file === "ps" && Array.isArray(args)) {
              return handlePs(args);
            }
            return promisify(actual.execFile)(
              file,
              args,
              options as Parameters<typeof actual.execFile>[2],
            );
          },
        },
      );
      return {
        ...actual,
        execFile: mockExecFile,
      };
    });

    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const mod = await import("../src/reaper.js");
      // 1. Both recorded-process and marker paths with stale bulk snapshot -> live inspectProcess catches PID reuse on the ps backend.
      const report = await mod.reapOrphanProcesses({
        recorded: [{ pid: targetPid, pgid: targetPid, startTime: oldStart }],
        scanThreadMarkers: true,
        processScope: scope,
        graceMs: 100,
      });
      expect(report.recorded).toHaveLength(1);
      expect(report.recorded[0]).toMatchObject({
        status: "skipped",
        reason: "identity_mismatch",
      });
      expect(report.markers).toHaveLength(1);
      expect(report.markers[0]).toMatchObject({ status: "skipped", reason: "identity_mismatch" });
      expect(perPidChecks).toEqual(expect.arrayContaining([String(targetPid), String(markerPid)]));
      expect(killSpy).not.toHaveBeenCalled();

      // 2. recorded=[] marker path must also re-verify live via inspectProcess before signaling.
      perPidChecks.length = 0;
      const fastReport = await mod.reapOrphanProcesses({
        recorded: [],
        scanThreadMarkers: true,
        processScope: scope,
        graceMs: 100,
      });
      expect(fastReport.markers).toHaveLength(1);
      expect(fastReport.markers[0]).toMatchObject({
        status: "skipped",
        reason: "identity_mismatch",
      });
      expect(perPidChecks).toEqual([String(markerPid)]);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });

  test("bounds inspectProcess concurrency and does not misclassify ps EAGAIN spawn failures as not_found or already_dead", async () => {
    vi.resetModules();
    const startTime = "Mon Jan  1 00:00:00 2026";
    const reusedTime = "Tue Jan  2 12:34:56 2026";
    const scope = "scope_eagain_check";
    const pids = [99801, 99802, 99803, 99804, 99805, 99806];
    let inFlightPerPid = 0;
    let maxInFlightPerPid = 0;
    let mode:
      | "bounded_concurrency"
      | "transient_eagain"
      | "persistent_eagain"
      | "ps_exit1_stderr"
      | "ps_exit1_empty"
      | "recorded_eagain_marker_ok" = "bounded_concurrency";
    let eagainCount = 0;
    const inspectedMarkerPids: string[] = [];
    const markerOnlyPid = 99899;

    vi.doMock("node:child_process", async () => {
      const actual =
        await vi.importActual<typeof import("node:child_process")>("node:child_process");
      const { promisify } = await import("node:util");
      const runPs = async (
        args: readonly string[],
      ): Promise<{ stdout: string; stderr: string }> => {
        if (args[0] === "-p") {
          const pidStr = args[1] ?? "";
          if (pidStr === String(markerOnlyPid)) {
            inspectedMarkerPids.push(pidStr);
          }
          inFlightPerPid += 1;
          maxInFlightPerPid = Math.max(maxInFlightPerPid, inFlightPerPid);
          try {
            await new Promise((r) => setTimeout(r, 5));
            if (mode === "persistent_eagain") {
              const err = Object.assign(new Error("spawn ps EAGAIN"), { code: "EAGAIN" });
              throw err;
            }
            if (mode === "recorded_eagain_marker_ok") {
              if (pidStr === String(pids[0])) {
                const err = Object.assign(new Error("spawn ps EAGAIN"), { code: "EAGAIN" });
                throw err;
              }
              return { stdout: `  ${pidStr} ${pidStr} 1 ${reusedTime}\n`, stderr: "" };
            }
            if (mode === "ps_exit1_stderr") {
              const err = Object.assign(new Error("ps exited 1"), {
                code: 1,
                killed: false,
                signal: null,
                stdout: "",
                stderr: "fatal library error, reap\n",
              });
              throw err;
            }
            if (mode === "ps_exit1_empty") {
              const err = Object.assign(new Error("ps exited 1"), {
                code: 1,
                killed: false,
                signal: null,
                stdout: "",
                stderr: "",
              });
              throw err;
            }
            if (mode === "transient_eagain" && eagainCount < 2) {
              eagainCount += 1;
              const err = Object.assign(new Error("spawn ps EAGAIN"), { code: "EAGAIN" });
              throw err;
            }
            // Return mismatched startTime so no signal is sent while proving inspectProcess succeeded.
            return { stdout: `  ${pidStr} ${pidStr} 1 ${reusedTime}\n`, stderr: "" };
          } finally {
            inFlightPerPid -= 1;
          }
        }
        const isMarkerPs = args.some((a) => a.includes("command="));
        if (isMarkerPs) {
          const mPid = mode === "recorded_eagain_marker_ok" ? markerOnlyPid : pids[0];
          return {
            stdout: `  ${mPid} ${mPid} 1 ${startTime} node worker.js ${PROCESS_SCOPE_ENV}=${scope} ${THREAD_MARKER_ENV}=thr_eagain\n`,
            stderr: "",
          };
        }
        return {
          stdout: [
            `  ${process.pid} ${process.pid} ${process.ppid} ${startTime}`,
            ...pids.map((p) => `  ${p} ${p} 1 ${startTime}`),
            `  ${markerOnlyPid} ${markerOnlyPid} 1 ${startTime}`,
          ].join("\n"),
          stderr: "",
        };
      };
      const mockExecFile = Object.assign(
        (
          file: string,
          args: readonly string[],
          optionsOrCb: unknown,
          maybeCb?: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          const cb = typeof optionsOrCb === "function" ? (optionsOrCb as typeof maybeCb) : maybeCb;
          if (file === "ps" && Array.isArray(args)) {
            void runPs(args).then(
              (res) => cb?.(null, res.stdout, res.stderr),
              (err) => cb?.(err instanceof Error ? err : new Error(String(err)), "", ""),
            );
            return;
          }
          return (actual.execFile as (...a: unknown[]) => unknown)(
            file,
            args,
            optionsOrCb,
            maybeCb,
          );
        },
        {
          [promisify.custom]: async (file: string, args: readonly string[], options?: unknown) => {
            if (file === "ps" && Array.isArray(args)) {
              return runPs(args);
            }
            return promisify(actual.execFile)(
              file,
              args,
              options as Parameters<typeof actual.execFile>[2],
            );
          },
        },
      );
      return {
        ...actual,
        execFile: mockExecFile,
      };
    });

    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const mod = await import("../src/reaper.js");

      // 1. Bounded inspectProcess concurrency across 6 candidates (never > 2 simultaneous ps spawns)
      mode = "bounded_concurrency";
      const boundedReport = await mod.reapOrphanProcesses({
        recorded: pids.map((pid) => ({ pid, pgid: pid, startTime })),
        scanThreadMarkers: false,
      });
      expect(maxInFlightPerPid).toBeGreaterThanOrEqual(1);
      expect(maxInFlightPerPid).toBeLessThanOrEqual(2);
      expect(
        boundedReport.recorded.every(
          (r) => r.status === "skipped" && r.reason === "identity_mismatch",
        ),
      ).toBe(true);

      // 2. Transient EAGAIN retries and succeeds instead of reporting not_found / already_dead
      mode = "transient_eagain";
      eagainCount = 0;
      const retriedReport = await mod.reapOrphanProcesses({
        recorded: [{ pid: pids[0] ?? 99801, pgid: pids[0] ?? 99801, startTime }],
        scanThreadMarkers: false,
      });
      expect(eagainCount).toBe(2);
      expect(retriedReport.recorded[0]).toMatchObject({
        status: "skipped",
        reason: "identity_mismatch",
      });

      // 3. Persistent EAGAIN rejects on both recorded and marker paths rather than falsely reporting not_found/already_dead
      mode = "persistent_eagain";
      await expect(
        mod.reapOrphanProcesses({
          recorded: [{ pid: pids[0] ?? 99801, pgid: pids[0] ?? 99801, startTime }],
          scanThreadMarkers: false,
        }),
      ).rejects.toThrow(/EAGAIN/);

      await expect(
        mod.reapOrphanProcesses({
          recorded: [],
          scanThreadMarkers: true,
          processScope: scope,
        }),
      ).rejects.toThrow(/EAGAIN/);

      // 4. ps exit code 1 with non-empty stderr is treated as inspect_error (NOT not_found),
      //    while ps exit code 1 with empty stdout/stderr still returns not_found.
      mode = "ps_exit1_stderr";
      await expect(
        mod.reapOrphanProcesses({
          recorded: [{ pid: pids[0] ?? 99801, pgid: pids[0] ?? 99801, startTime }],
          scanThreadMarkers: false,
        }),
      ).rejects.toThrow(/ps exited 1/);

      mode = "ps_exit1_empty";
      const missingReport = await mod.reapOrphanProcesses({
        recorded: [{ pid: pids[0] ?? 99801, pgid: pids[0] ?? 99801, startTime }],
        scanThreadMarkers: false,
      });
      expect(missingReport.recorded[0]).toMatchObject({ status: "skipped", reason: "not_found" });

      // 5. When recorded PID inspection fails with EAGAIN, marker reaping STILL runs before rejecting.
      mode = "recorded_eagain_marker_ok";
      inspectedMarkerPids.length = 0;
      await expect(
        mod.reapOrphanProcesses({
          recorded: [{ pid: pids[0] ?? 99801, pgid: pids[0] ?? 99801, startTime }],
          scanThreadMarkers: true,
          processScope: scope,
        }),
      ).rejects.toThrow(/EAGAIN/);
      expect(inspectedMarkerPids).toEqual([String(markerOnlyPid)]);

      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });
});

it("引用符・空文字・末尾の区切りと UTF-16 を引数単位で保持する", async () => {
  const args = ["", "a b", "a\tb", 'a\\"b', "日本語\\", "%VAR% & ^"];
  const shim = spawnWithShim({
    command: process.execPath,
    args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", ...args],
    threadId: "quoted",
  });
  try {
    expect(await readFirstJsonLine(shim.child.stdout)).toEqual(args);
    expect((await shim.exited).code).toBe(0);
  } finally {
    await shim.stop();
  }
});

it.runIf(process.platform === "win32")(
  "shim 自体が強制終了しても Job の全子孫を回収する",
  async () => {
    const shim = spawnWithShim({
      command: process.execPath,
      args: [
        "-e",
        "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(JSON.stringify([process.pid,c.pid]));setInterval(()=>{},1000)",
      ],
      threadId: "win-job",
      graceMs: 0,
    });
    try {
      const children = await readFirstJsonLine<number[]>(shim.child.stdout);
      expect(shim.startTime).toMatch(/^win32:\d+$/);
      shim.child.kill("SIGKILL");
      await shim.exited;
      for (const pid of children) expect(await waitForPidDead(pid)).toBe(true);
    } finally {
      await shim.stop();
    }
  },
);

it.runIf(process.platform === "win32")(
  "猶予期間内に標準入力の終了を受けた子の終了コードを保持する",
  async () => {
    const shim = spawnWithShim({
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.resume();process.stdin.on('end',()=>process.exit(42));console.log(JSON.stringify(process.env.ANYPROJECTS_THREAD_ID))",
      ],
      threadId: "grace",
      graceMs: 3000,
    });
    try {
      expect(await readFirstJsonLine(shim.child.stdout)).toBe("grace");
      shim.closeLifeline();
      shim.child.stdin.end();
      expect((await shim.exited).code).toBe(42);
    } finally {
      await shim.stop();
    }
  },
);

it.runIf(process.platform === "win32")(
  "猶予ゼロで lifeline を失うと直ちに Job を停止する",
  async () => {
    const shim = spawnWithShim({
      command: process.execPath,
      args: ["-e", "console.log(process.pid);setInterval(()=>{},1000)"],
      threadId: "no-grace",
      graceMs: 0,
    });
    try {
      const pid = await readFirstJsonLine<number>(shim.child.stdout);
      shim.closeLifeline();
      expect((await shim.exited).code).toBe(137);
      expect(await waitForPidDead(pid)).toBe(true);
    } finally {
      await shim.stop();
    }
  },
);
