import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { LOCAL_WS_TOKEN_PREFIX } from "@anyprojects/contracts";

export const LOCAL_WS_TOKEN_FILE_NAME = "local-ws.token";
const LOCAL_WS_TOKEN_FILE_MODE = 0o600;
const LOCAL_WS_TOKEN_DIR_MODE = 0o700;
const LOCAL_WS_TOKEN_BYTES = 32;

const pendingTokenLoads = new Map<string, Promise<string>>();

/** Returns `true` when `value` is a syntactically valid `apl_...` local WS token. */
export function isValidLocalWsToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(LOCAL_WS_TOKEN_PREFIX) &&
    value.length >= LOCAL_WS_TOKEN_PREFIX.length + 16 &&
    !/\s/.test(value)
  );
}

/** Generates a fresh process-local `apl_...` WebSocket authentication token. */
export function generateEphemeralLocalWsToken(): string {
  return `${LOCAL_WS_TOKEN_PREFIX}${randomBytes(LOCAL_WS_TOKEN_BYTES).toString("base64url")}`;
}

/** Constant-time UTF-8 equality check for bearer / local WS capability tokens. */
export function constantTimeTokenEqual(a: string, b: string): boolean {
  if (a.length === 0 || b.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

async function writeLocalWsTokenAtomically(
  resolvedDir: string,
  targetPath: string,
  token: string,
): Promise<void> {
  await mkdir(resolvedDir, { recursive: true, mode: LOCAL_WS_TOKEN_DIR_MODE });
  const tempPath = join(
    resolvedDir,
    `${LOCAL_WS_TOKEN_FILE_NAME}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    await writeFile(tempPath, `${token}\n`, { encoding: "utf8", mode: LOCAL_WS_TOKEN_FILE_MODE });
    await chmod(tempPath, LOCAL_WS_TOKEN_FILE_MODE);
    await rename(tempPath, targetPath);
    await chmod(targetPath, LOCAL_WS_TOKEN_FILE_MODE);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Loads `<dataDir>/local-ws.token` or atomically creates one with `0o600` permissions.
 * Concurrent calls for the same `dataDir` in-process coalesce onto the same load/create.
 */
export async function loadOrCreateLocalWsToken(dataDir: string): Promise<string> {
  const resolvedDir = resolve(dataDir);
  const existingLoad = pendingTokenLoads.get(resolvedDir);
  if (existingLoad) {
    return existingLoad;
  }

  const loadPromise = (async () => {
    const targetPath = join(resolvedDir, LOCAL_WS_TOKEN_FILE_NAME);
    try {
      const raw = (await readFile(targetPath, "utf8")).trim();
      if (isValidLocalWsToken(raw)) {
        await chmod(targetPath, LOCAL_WS_TOKEN_FILE_MODE);
        return raw;
      }
    } catch (err) {
      const code =
        err instanceof Error && "code" in err ? (err as NodeJS.ErrnoException).code : undefined;
      if (code !== "ENOENT") {
        throw err;
      }
    }

    const token = generateEphemeralLocalWsToken();
    await writeLocalWsTokenAtomically(resolvedDir, targetPath, token);
    return token;
  })();

  pendingTokenLoads.set(resolvedDir, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (pendingTokenLoads.get(resolvedDir) === loadPromise) {
      pendingTokenLoads.delete(resolvedDir);
    }
  }
}
