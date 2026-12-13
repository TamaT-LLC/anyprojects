import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { validateUdsSocketPathLength } from "../src/mcp/uds-mcp-server.js";

const execFileAsync = promisify(execFile);

describe("CLI startup failure reporting & UDS path length validation", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates UDS socket path UTF-8 byte length against platform sun_path limits", () => {
    expect(() => validateUdsSocketPathLength("/tmp/anyp/control.sock", "darwin")).not.toThrow();
    expect(() =>
      validateUdsSocketPathLength(`/${"a".repeat(120)}/control.sock`, "win32"),
    ).not.toThrow();

    const longDarwinPath = `/${"a".repeat(95)}/control.sock`;
    expect(() => validateUdsSocketPathLength(longDarwinPath, "darwin")).toThrow(
      /sun_path limit.*--data-dir/i,
    );

    const longLinuxPath = `/${"a".repeat(100)}/control.sock`;
    expect(() => validateUdsSocketPathLength(longLinuxPath, "linux")).toThrow(
      /sun_path limit.*--data-dir/i,
    );
  });

  it("exits non-zero with diagnostic stderr when --data-dir produces an overlong control.sock path", async () => {
    if (process.platform === "win32") {
      return;
    }
    const baseDir = mkdtempSync(join(tmpdir(), "anyp-cli-uds-"));
    tempDirs.push(baseDir);
    const longDataDir = join(baseDir, "very-long-directory-segment-".repeat(4));

    const tsxBin = resolve(import.meta.dirname, "../node_modules/.bin/tsx");
    const cliEntry = resolve(import.meta.dirname, "../src/cli.ts");

    let exitCode: number | string | undefined;
    let stderr = "";
    try {
      await execFileAsync(tsxBin, [cliEntry, "--port", "0", "--data-dir", longDataDir], {
        timeout: 15_000,
      });
      exitCode = 0;
    } catch (err) {
      const execErr = err as { code?: number | string; stderr?: string };
      exitCode = execErr.code;
      stderr = execErr.stderr ?? "";
    }

    expect(exitCode).toBe(1);
    expect(stderr).toMatch(/fatal startup error/i);
    expect(stderr).toMatch(/sun_path limit/i);
    expect(stderr).toMatch(/--data-dir/i);
  });
});
