import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { logLifecycle } from "../src/runtime/daemon-log.js";
import { PausableBudgetTimer } from "../src/runtime/session-manager.js";
import { startAnyProjectsServer } from "../src/server.js";

it("通信が続いても総時間上限で一度だけ期限切れになる", () => {
  vi.useFakeTimers();
  try {
    const expire = vi.fn();
    const timer = new PausableBudgetTimer(90000, Date.now, expire, 240000);
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(75000);
      timer.recordActivity();
    }
    vi.advanceTimersByTime(90000);
    expect(expire).toHaveBeenCalledExactlyOnceWith("hard_cap_240s");
  } finally {
    vi.useRealTimers();
  }
});
it("ドレインと制御ソケットの停止理由を記録し、ログは二世代でリンクをたどらない", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ap-lifecycle-"));
  try {
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      buildId: "test",
      scanThreadMarkersOnStartup: false,
    });
    const lifecycle = server.daemonLifecycle;
    const status = lifecycle.getStatus();
    try {
      await lifecycle.beginDrain({ reason: "update" });
      await lifecycle.cancelDrain();
      await lifecycle.beginDrain({ reason: "upgrade" });
      lifecycle.requestShutdown({ force: false });
    } finally {
      await server.shutdown();
    }
    const dir = join(dataDir, "logs"),
      file = join(dir, "daemon.jsonl");
    const rows = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows.map((row) => row.event)).toEqual([
      "daemon_started",
      "daemon_drain_started",
      "daemon_drain_cancelled",
      "daemon_drain_started",
      "daemon_shutdown",
      "daemon_shutdown",
    ]);
    expect(rows.at(-1)).toMatchObject({
      stage: "completed",
      reason: "control.sock: shutdown upgrade",
      epoch: server.epoch,
      buildId: "test",
      pid: process.pid,
    });
    if (process.platform === "win32") return;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const log = () => logLifecycle(dataDir, server.epoch, status, "daemon_started", "test");
    for (let i = 0; i < 3; i++) {
      writeFileSync(file, Buffer.alloc(5 * 1024 * 1024));
      log();
    }
    expect(existsSync(`${file}.2`)).toBe(true);
    expect(existsSync(`${file}.3`)).toBe(false);
    unlinkSync(file);
    const other = join(dir, "other");
    writeFileSync(other, "keep");
    symlinkSync(other, file);
    log();
    expect(readFileSync(other, "utf8")).toBe("keep");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
