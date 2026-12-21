import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

function owned(file: string, uid: number, kind: "socket" | "directory" | "file") {
  try {
    const stat = lstatSync(file);
    return (
      stat.uid === uid &&
      (stat.mode & 0o777) === (kind === "directory" ? 0o700 : 0o600) &&
      (kind === "socket"
        ? stat.isSocket()
        : kind === "directory"
          ? stat.isDirectory()
          : stat.isFile())
    );
  } catch {
    return false;
  }
}

// 起動後にサーバーが生成するため、接続のたびに再解決する。
export function linuxControlPath(
  dataDir: string,
  runtime: string | undefined,
  uid: number,
  fallback: string,
) {
  const run = path.join(dataDir, "run");
  const manifest = path.join(run, "endpoints.json");
  if (owned(run, uid, "directory") && owned(manifest, uid, "file")) {
    try {
      const { controlSocketPath: file } = JSON.parse(readFileSync(manifest, "utf8"));
      if (
        typeof file === "string" &&
        path.isAbsolute(file) &&
        path.basename(file) === "control.sock" &&
        owned(path.dirname(file), uid, "directory") &&
        owned(file, uid, "socket")
      )
        return file;
    } catch {
      /* 起動途中の記録は次回の接続で再確認する。 */
    }
  }
  if (runtime && path.isAbsolute(runtime) && owned(runtime, uid, "directory")) {
    const dir = path.join(runtime, "anyprojects");
    const socket = path.join(dir, "control.sock");
    if (owned(dir, uid, "directory") && owned(socket, uid, "socket")) return socket;
  }
  return fallback;
}
