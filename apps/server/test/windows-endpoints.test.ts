import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonEndpointsPath } from "@anyprojects/contracts";
import { acquireFileLock } from "@anyprojects/mcp-bridge";
import { expect, it } from "vitest";
import { prepareWindowsEndpoints } from "../src/daemon-endpoints.js";
import { defaultVerifyRoot } from "../src/security/private-dir.js";

it("Windows の接続先はロック取得後に生成し、公開前と終了後には読み取れない", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ap-pipe-"));
  const scope = "0123456789abcdef".repeat(4);
  const file = daemonEndpointsPath({ dataDir });
  const lock = await acquireFileLock(join(dataDir, "server.lock"));
  try {
    expect(defaultVerifyRoot(scope, { LOCALAPPDATA: tmpdir() }, "win32")).toBe(
      join(tmpdir(), "anyprojects-cache", "verify", scope.slice(0, 16)),
    );
    const first = await prepareWindowsEndpoints(dataDir, "first", lock, scope);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    await first.publish();
    const record = JSON.parse(await readFile(file, "utf8"));
    expect(record.controlSocketPath).toMatch(
      /^\\\\\.\\pipe\\anyprojects-0123456789ab-[a-f0-9]{16}-control$/,
    );
    expect(record.mcpSocketPath).toBe(record.controlSocketPath.replace(/-control$/, "-mcp"));
    await first.cleanup(true);
    const next = await prepareWindowsEndpoints(dataDir, "second", lock, scope);
    expect(next.controlSocketPath).not.toBe(first.controlSocketPath);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    await next.publish();
    await next.cleanup();
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    await lock.release();
    await expect(prepareWindowsEndpoints(dataDir, "third", lock, scope)).rejects.toThrow(
      "server.lock",
    );
  } finally {
    await lock.release();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }
});
