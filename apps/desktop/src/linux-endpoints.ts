import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  CONTROL_SOCKET_FILE_NAME,
  daemonEndpointsPath,
  MAX_UNIX_SOCKET_PATH_BYTES_LINUX,
  parseDaemonEndpoints,
  utf8ByteLength,
} from "@anyprojects/contracts";

const fits = (file: string) => utf8ByteLength(file) <= MAX_UNIX_SOCKET_PATH_BYTES_LINUX;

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
          : stat.isFile() && stat.size <= 4096)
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
  const manifest = daemonEndpointsPath({ dataDir });
  const run = path.dirname(manifest);
  if (owned(run, uid, "directory") && owned(manifest, uid, "file")) {
    try {
      const file = parseDaemonEndpoints(readFileSync(manifest, "utf8"))?.controlSocketPath;
      if (
        file &&
        path.basename(file) === CONTROL_SOCKET_FILE_NAME &&
        owned(path.dirname(file), uid, "directory") &&
        owned(file, uid, "socket")
      )
        return file;
    } catch {
      /* 起動途中の記録は次回の接続で再確認する。 */
    }
  }
  const root = runtime?.trim();
  if (root && path.isAbsolute(root) && owned(path.resolve(root), uid, "directory")) {
    const dir = path.join(root, "anyprojects");
    const socket = path.join(dir, CONTROL_SOCKET_FILE_NAME);
    if (fits(socket) && owned(dir, uid, "directory") && owned(socket, uid, "socket")) return socket;
  }
  // 上限を超えたパスを connect に渡すと切り詰められて別のソケットに接続し得る。
  return fits(fallback) ? fallback : null;
}
