import { randomBytes, randomUUID } from "node:crypto";
import {
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  CONTROL_SOCKET_FILE_NAME,
  type DaemonEndpointsRecord,
  daemonEndpointsPath,
  MAX_UNIX_SOCKET_PATH_BYTES_LINUX,
  MCP_SOCKET_FILE_NAME,
  parseDaemonEndpoints,
  resolveDaemonSocketPath,
  utf8ByteLength,
} from "@anyprojects/contracts";
import { type FileLockHandle, tryAcquireFileLock } from "@anyprojects/mcp-bridge";
import { absoluteXdgPath, ensurePrivateDir } from "./security/private-dir.js";

const fallbackRoot = "/tmp";

async function cleanupTempDir(dir: string, uid: number): Promise<void> {
  if (
    dir !== join(fallbackRoot, basename(dir)) ||
    !new RegExp(`^ap-${uid}-[a-zA-Z0-9]{6}$`).test(basename(dir))
  )
    return;
  // 古い記録が指す先は信用しない。リンクを辿らず、既知のソケット以外は残す。
  const info = await lstat(dir).catch(() => null);
  if (!info?.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) return;
  for (const name of [CONTROL_SOCKET_FILE_NAME, MCP_SOCKET_FILE_NAME]) {
    const path = join(dir, name);
    const socket = await lstat(path).catch(() => null);
    if (socket?.isSocket() && socket.uid === uid) await unlink(path);
  }
  await rmdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOTEMPTY" && err.code !== "ENOENT") throw err;
  });
}

async function acquireRuntimeDir(runtimeDir: string | undefined, shimPath?: string) {
  if (!runtimeDir) return null;
  const dir = join(runtimeDir, "anyprojects");
  if (utf8ByteLength(join(dir, CONTROL_SOCKET_FILE_NAME)) > MAX_UNIX_SOCKET_PATH_BYTES_LINUX)
    return null;
  try {
    // WSLg 等で所有者やモードが一致しない場合も XDG 自体の権限は変更しない。
    await ensurePrivateDir(runtimeDir, { checkOnly: true });
    await ensurePrivateDir(dir);
  } catch {
    return null;
  }
  // dataDir が異なるプロセス間でも共通のソケットを上書きさせない。
  return tryAcquireFileLock(join(dir, "sockets.lock"), { shimPath });
}

/** server.lock 保持中だけ確保・公開・破棄する。 */
export async function prepareLinuxEndpoints(
  dataDir: string,
  epoch: string,
  serverLock: FileLockHandle,
  runtimeDir?: string,
  shimPath?: string,
) {
  if (serverLock.released || serverLock.lockPath !== join(dataDir, "server.lock"))
    throw new Error("Missing server.lock");
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Missing uid");
  const file = daemonEndpointsPath({ dataDir });
  await ensurePrivateDir(dirname(file));
  const previous = await lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
  if (previous) {
    if (previous.isFile() && previous.uid === uid && previous.size <= 4096) {
      const record = parseDaemonEndpoints(await readFile(file, "utf8"));
      const dir = record?.tempSocketDir;
      if (
        dir &&
        record.controlSocketPath === join(dir, CONTROL_SOCKET_FILE_NAME) &&
        record.mcpSocketPath === join(dir, MCP_SOCKET_FILE_NAME)
      ) {
        await cleanupTempDir(dir, uid);
      }
    }
    await unlink(file);
  }
  const runtimeRoot = absoluteXdgPath(runtimeDir);
  const runtimeLock = await acquireRuntimeDir(runtimeRoot, shimPath);
  let tempSocketDir: string | null = null;
  const cleanup = async (crash = false) => {
    try {
      if (!crash) {
        await rm(file, { force: true });
        if (tempSocketDir) await cleanupTempDir(tempSocketDir, uid);
      }
    } finally {
      await runtimeLock?.release();
    }
  };
  try {
    if (
      !runtimeLock &&
      utf8ByteLength(join(dataDir, CONTROL_SOCKET_FILE_NAME)) > MAX_UNIX_SOCKET_PATH_BYTES_LINUX
    ) {
      tempSocketDir = await mkdtemp(join(fallbackRoot, `ap-${uid}-`));
      await ensurePrivateDir(tempSocketDir);
    }
    const options = {
      platform: "linux",
      dataDir,
      ...(runtimeLock && runtimeRoot ? { runtimeDir: runtimeRoot } : {}),
      ...(tempSocketDir ? { tempSocketDir } : {}),
    };
    const controlSocketPath = resolveDaemonSocketPath(options).socketPath;
    const mcpSocketPath = resolveDaemonSocketPath({
      ...options,
      fileName: MCP_SOCKET_FILE_NAME,
    }).socketPath;
    const publish = publishEndpoints(file, epoch, controlSocketPath, mcpSocketPath, tempSocketDir);
    return { controlSocketPath, mcpSocketPath, publish, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function publishEndpoints(
  file: string,
  epoch: string,
  controlSocketPath: string,
  mcpSocketPath: string,
  tempSocketDir: string | null,
) {
  return async () => {
    const record: DaemonEndpointsRecord = {
      version: 1,
      pid: process.pid,
      epoch,
      controlSocketPath,
      mcpSocketPath,
      tempSocketDir,
      updatedAt: Date.now(),
    };
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
  };
}

export async function prepareWindowsEndpoints(
  dataDir: string,
  epoch: string,
  serverLock: FileLockHandle,
  scope: string,
) {
  if (serverLock.released || serverLock.lockPath !== join(dataDir, "server.lock"))
    throw new Error("Missing server.lock");
  const file = daemonEndpointsPath({ dataDir: await realpath(dataDir) });
  await ensurePrivateDir(dirname(file));
  if (!(await lstat(dirname(file))).isDirectory()) throw new Error("Invalid endpoint directory");
  await rm(file, { force: true });
  const prefix = `\\\\.\\pipe\\anyprojects-${scope.slice(0, 12)}-${randomBytes(8).toString("hex")}`;
  const controlSocketPath = `${prefix}-control`;
  const mcpSocketPath = `${prefix}-mcp`;
  return {
    controlSocketPath,
    mcpSocketPath,
    publish: publishEndpoints(file, epoch, controlSocketPath, mcpSocketPath, null),
    async cleanup(crash = false) {
      if (!crash) await rm(file, { force: true });
    },
  };
}
