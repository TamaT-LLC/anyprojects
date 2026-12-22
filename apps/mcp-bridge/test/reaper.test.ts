import { describe, expect, it, vi } from "vitest";
import {
  getProcessStartTime,
  getProcessStartTimeSync,
  inspectProcess,
  scanThreadMarkerProcesses,
  verifyProcessIdentity,
} from "../src/index.js";
import { parseProcStat } from "../src/proc.js";

describe("Linux /proc", () => {
  const raw = `1234 (evil ) (name)\n) S 1 1234 ${Array.from({ length: 16 }, (_, i) => i + 6).join(" ")} 9007199254740993 23\n`;
  it("comm 内の改行と括弧を無視し、第22フィールドを精度を落とさず読む", () => {
    expect(parseProcStat(raw, "a")).toEqual({
      pid: 1234,
      ppid: 1,
      pgid: 1234,
      startTime: "linux:a:9007199254740993",
    });
    expect(() => parseProcStat("1234 (bad) S 1 1234", "a")).toThrow();
  });
  it("再起動前の同一 ticks や旧 ps 形式は一致しない", () => {
    const live = parseProcStat(raw, "current");
    expect(verifyProcessIdentity(parseProcStat(raw, "previous"), live)).toBe(false);
    expect(verifyProcessIdentity({ ...live, startTime: "Mon Jan  1 00:00:00 2020" }, live)).toBe(
      false,
    );
    expect(verifyProcessIdentity(live, live)).toBe(true);
  });
  it.runIf(process.platform === "linux")(
    "記録済み PID と ticks が同一でも boot_id が違えば停止しない",
    async () => {
      vi.resetModules();
      const pid = 99991;
      const live = {
        pid,
        ppid: 1,
        pgid: pid,
        startTime: "linux:11111111-1111-4111-8111-111111111111:900",
      };
      vi.doMock("../src/proc.js", async () => {
        const actual = await vi.importActual<typeof import("../src/proc.js")>("../src/proc.js");
        return {
          ...actual,
          readProcStat: async (id: number) => (id === pid ? live : actual.readProcStat(id)),
        };
      });
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        const { reapOrphanProcesses } = await import("../src/reaper.js");
        const record = {
          pid,
          pgid: pid,
          startTime: "linux:22222222-2222-4222-8222-222222222222:900",
        };
        const result = await reapOrphanProcesses({ recorded: [record], scanThreadMarkers: false });
        expect(result.recorded).toEqual([
          { record, status: "skipped", reason: "identity_mismatch" },
        ]);
        expect(kill).not.toHaveBeenCalled();
      } finally {
        kill.mockRestore();
        vi.doUnmock("../src/proc.js");
        vi.resetModules();
      }
    },
  );
  it.runIf(process.platform === "linux")(
    "マーカー発見後に PID が再利用された場合は送信直前の再検査で止める",
    async () => {
      vi.resetModules();
      let inspected = 0;
      const pid = 99991;
      vi.doMock("node:fs/promises", async () => {
        const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        return {
          ...fs,
          readdir: async () => [String(pid)],
          stat: async () => ({ uid: process.getuid?.() }),
          readFile: async (path: string, encoding: "utf8") => {
            if (path === `/proc/${pid}/stat`)
              return `${pid} (node) S 1 ${pid} ${"0 ".repeat(16)}${++inspected}`;
            if (path === `/proc/${pid}/environ`)
              return "ANYPROJECTS_THREAD_ID=worker\0ANYPROJECTS_PROCESS_SCOPE=mine\0";
            if (path === `/proc/${pid}/cmdline`) return "node\0worker.js\0";
            return fs.readFile(path, encoding);
          },
        };
      });
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        const { reapOrphanProcesses } = await import("../src/reaper.js");
        const result = await reapOrphanProcesses({ processScope: "mine" });
        expect(result.markers).toMatchObject([
          {
            status: "skipped",
            reason: "identity_mismatch",
            process: { pid, command: "node worker.js" },
          },
        ]);
        expect(inspected).toBe(2);
        expect(kill).not.toHaveBeenCalled();
      } finally {
        kill.mockRestore();
        vi.doUnmock("node:fs/promises");
        vi.resetModules();
      }
    },
  );
  it.runIf(process.platform === "linux")("ps のない PATH でも検査と走査が可能", async () => {
    vi.stubEnv("PATH", "/nonexistent");
    try {
      const time = getProcessStartTimeSync(process.pid);
      expect(time).toMatch(/^linux:[a-f0-9-]{36}:\d+$/);
      expect(await getProcessStartTime(process.pid)).toBe(time);
      expect((await inspectProcess(process.pid))?.startTime).toBe(time);
      expect(await scanThreadMarkerProcesses({ processScope: "missing-scope" })).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it.runIf(process.platform === "win32")(
  "同じハンドルで開始時刻を再検査し、再利用された PID を停止しない",
  async () => {
    const { spawn, spawnSync } = await import("node:child_process");
    const { resolveProcessShimPath } = await import("../src/shim.js");
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      if (!child.pid) throw new Error("起動失敗");
      const start = getProcessStartTimeSync(child.pid);
      expect(start).toMatch(/^win32:\d+$/);
      expect(await getProcessStartTime(child.pid)).toBe(start);
      const kill = (expected: string) =>
        spawnSync(resolveProcessShimPath(), ["--kill-verified", String(child.pid), expected], {
          windowsHide: true,
        }).status;
      expect(kill("win32:0")).toBe(4);
      expect((await inspectProcess(child.pid))?.startTime).toBe(start);
      expect(kill(start)).toBe(0);
      expect(await inspectProcess(child.pid)).toBeNull();
    } finally {
      child.kill();
    }
  },
);

it("Windows でアクセス拒否された PID と終了直前に所有者が変わった PID をスキップする", async () => {
  const { promisify } = await import("node:util");
  vi.resetModules();
  const invoke = vi.fn(async (_file: string, [mode, pid]: string[]) => {
    if (pid === "99101" || mode === "--kill-verified") {
      throw Object.assign(new Error("ERROR_ACCESS_DENIED"), { code: mode === "--inspect" ? 3 : 4 });
    }
    return { stdout: "win32:123\n" };
  });
  vi.doMock("node:child_process", async () => ({
    ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: invoke }),
  }));
  try {
    const { reapOrphanProcesses } = await import("../src/reaper.js");
    const { PROCESS_SHIM_ENV } = await import("../src/shim.js");
    vi.stubEnv(PROCESS_SHIM_ENV, process.execPath);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const recorded = [99101, 99102].map((pid) => ({ pid, pgid: pid, startTime: "win32:123" }));
    const result = await reapOrphanProcesses({ recorded });
    expect(result.recorded).toMatchObject([
      { status: "skipped", reason: "not_found" },
      { status: "skipped", reason: "identity_mismatch" },
    ]);
    expect(
      invoke.mock.calls
        .filter(([, args]) => args[0] === "--kill-verified")
        .map(([, args]) => args[1]),
    ).toEqual(["99102"]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.doUnmock("node:child_process");
    vi.resetModules();
  }
});
