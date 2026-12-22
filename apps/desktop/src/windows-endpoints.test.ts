import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as contracts from "@anyprojects/contracts";
import { expect, it, vi } from "vitest";
import { windowsControlPath } from "./windows-endpoints.js";

it("未公開や不正な記録を拒否し接続ごとに公開値を取得する", async () => {
  const data = await fs.mkdtemp(path.join(tmpdir(), "pipes-"));
  try {
    const file = contracts.daemonEndpointsPath({ dataDir: data });
    expect(windowsControlPath(data)).toBeNull();
    await fs.mkdir(path.dirname(file));
    for (const raw of [
      "{",
      JSON.stringify({
        version: 1,
        pid: 42,
        updatedAt: 1,
        controlSocketPath: "/control",
        mcpSocketPath: "/mcp",
      }),
    ]) {
      await fs.writeFile(file, raw);
      expect(windowsControlPath(data)).toBeNull();
    }
    // PR-3a のパーサーを含まない基点でも、公開値の再解決を単独で検証する。
    const parse = vi.spyOn(contracts, "parseDaemonEndpoints");
    for (const epoch of ["a", "b"]) {
      const prefix = `\\\\.\\pipe\\anyprojects-0123456789ab-${epoch.repeat(16)}`;
      const record = {
        version: 1 as const,
        pid: 42,
        epoch,
        updatedAt: 1,
        controlSocketPath: `${prefix}-control`,
        mcpSocketPath: `${prefix}-mcp`,
        tempSocketDir: null,
      };
      const raw = JSON.stringify(record);
      await fs.writeFile(file, raw);
      if (process.platform !== "win32") parse.mockReturnValueOnce(record);
      expect(windowsControlPath(data)).toBe(record.controlSocketPath);
      expect(parse).toHaveBeenLastCalledWith(raw);
    }
  } finally {
    vi.restoreAllMocks();
    await fs.rm(data, { recursive: true, force: true });
  }
});
