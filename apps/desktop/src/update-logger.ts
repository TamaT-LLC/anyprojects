import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const maxBytes = 1024 * 1024;
const home = homedir();
const fields = [
  "deferredReason",
  "relaunchRequired",
  "staleDaemonOnly",
  "fromVersion",
  "fromBuildId",
  "version",
  "buildId",
  "source",
  "root",
  "translocated",
  "stage",
  "outcome",
  "rollback",
  "daemonRecovered",
  "oldPid",
  "newPid",
  "verb",
  "exitCode",
  "stderr",
] as const;
type LogFields = Partial<
  Record<(typeof fields)[number], string | number | boolean | null | undefined>
> & { error?: unknown };
export type UpdateLogger = (event: string, details?: LogFields) => void;

function sanitize(value: string) {
  // plist や環境ダンプは部分的にも残さない。
  if (
    /<(?:\?xml|!DOCTYPE|plist|dict|key|string)\b|(?:^|\s)[A-Z_][A-Z0-9_]*=|environment\s*=\s*\{/i.test(
      value,
    )
  )
    return "[redacted]";
  return value
    .replaceAll(home, "~")
    .replace(/\b[a-z][\w+.-]{0,31}:\/\/\S+|ap[ld]_[\w.+/=-]+/gi, "[redacted]")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .slice(0, 1024);
}

function pick(source: Record<string, unknown>, keys: readonly string[]) {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string") result[key] = sanitize(value);
    else if (typeof value === "number" || typeof value === "boolean" || value === null)
      result[key] = value;
  }
  return result;
}

function append(file: string, line: string) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) return;
  const flags =
    constants.O_WRONLY |
    constants.O_APPEND |
    constants.O_CREAT |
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
      if (!rotate || stat.size + Buffer.byteLength(line) <= maxBytes) {
        writeFileSync(fd, line);
        return;
      }
    } finally {
      closeSync(fd);
    }
    renameSync(file, `${file}.1`);
  }
}

export function createUpdateLogger(dataDir: string): UpdateLogger {
  const file = path.join(dataDir, "logs", "desktop-updater.log");
  return (event, details = {}) => {
    try {
      const record = pick(details, fields);
      const error = details.error;
      if (error !== undefined) {
        record["error"] =
          typeof error === "object" && error !== null
            ? pick(error as Record<string, unknown>, ["code", "syscall", "path", "message"])
            : { message: sanitize(String(error)) };
      }
      append(
        file,
        JSON.stringify({ time: new Date().toISOString(), event: sanitize(event), ...record }) +
          "\n",
      );
    } catch {
      // ログの失敗で更新や復旧を止めない。
    }
  };
}
