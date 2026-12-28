import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { DaemonStatusSnapshot } from "@anyprojects/contracts";

export function logLifecycle(
  dataDir: string,
  epoch: string,
  status: DaemonStatusSnapshot,
  event: "daemon_started" | "daemon_shutdown" | "daemon_drain_started" | "daemon_drain_cancelled",
  reason: string,
  stage?: "started" | "completed",
) {
  const { version, buildId, pid, wsPort, safeMode } = status;
  const line = `${JSON.stringify({
    timestamp: new Date().toISOString(),
    event,
    version,
    buildId: buildId ?? null,
    pid,
    epoch,
    wsPort,
    safeMode,
    reason: reason.slice(0, 512),
    stage,
  })}\n`;
  try {
    writeSync(process.stdout.fd, line);
  } catch {
    /* 標準出力が閉じていてもファイルへ記録する。 */
  }
  const dir = join(dataDir, "logs"),
    file = join(dir, "daemon.jsonl");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) return;
    if (process.getuid && (info.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
    const flags =
      constants.O_CREAT |
      constants.O_APPEND |
      constants.O_WRONLY |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK;
    for (const rotate of [true, false]) {
      if (!constants.O_NOFOLLOW && lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
        return;
      const fd = openSync(file, flags, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) return;
        fchmodSync(fd, 0o600);
        if (!rotate || stat.size + Buffer.byteLength(line) <= 5 * 1024 * 1024) {
          writeFileSync(fd, line);
          return;
        }
      } finally {
        closeSync(fd);
      }
      try {
        renameSync(`${file}.1`, `${file}.2`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      renameSync(file, `${file}.1`);
    }
  } catch {
    /* ログ障害で停止処理を妨げない。 */
  }
}
