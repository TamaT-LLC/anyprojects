import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  CONTROL_SOCKET_FILE_NAME,
  daemonEndpointsPath,
  MCP_SOCKET_FILE_NAME,
  parseDaemonEndpoints,
  resolveDaemonSocketPath,
} from "@anyprojects/contracts";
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

  it("starts cleanly via short fallback socket dir for a long --data-dir and reports duplicate-lock startup failures", async () => {
    if (process.platform === "win32") {
      return;
    }
    const baseDir = mkdtempSync(join(tmpdir(), "anyp-cli-uds-"));
    tempDirs.push(baseDir);
    const longDataDir = join(baseDir, "very-long-directory-segment-".repeat(4));
    const tsxBin = resolve(import.meta.dirname, "../node_modules/.bin/tsx");
    const cliEntry = resolve(import.meta.dirname, "../src/cli.ts");

    const child = spawn(
      tsxBin,
      [cliEntry, "--port", "0", "--data-dir", longDataDir, "--no-scan-thread-markers"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, XDG_RUNTIME_DIR: "" },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => {
          rejectReady(
            new Error(`Timed out waiting for CLI startup. stdout=${stdout} stderr=${stderr}`),
          );
        }, 12_000);
        const check = () => {
          if (stdout.includes("[anyprojects] listening on")) {
            clearTimeout(timer);
            resolveReady();
          }
        };
        child.stdout?.on("data", check);
        child.once("exit", (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`CLI exited early (${code}): ${stderr}`));
        });
      });

      const tempSocketDir =
        process.platform === "linux"
          ? parseDaemonEndpoints(
              readFileSync(daemonEndpointsPath({ dataDir: longDataDir }), "utf8"),
            )?.tempSocketDir
          : null;
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      const expectedControl = resolveDaemonSocketPath({
        dataDir: longDataDir,
        fileName: CONTROL_SOCKET_FILE_NAME,
        platform: process.platform,
        ...(tempSocketDir ? { tempSocketDir } : {}),
        ...(uid !== undefined ? { uid } : {}),
      });
      const expectedMcp = resolveDaemonSocketPath({
        dataDir: longDataDir,
        fileName: MCP_SOCKET_FILE_NAME,
        platform: process.platform,
        ...(tempSocketDir ? { tempSocketDir } : {}),
        ...(uid !== undefined ? { uid } : {}),
      });
      if (process.platform !== "linux") tempDirs.push(expectedControl.socketDir);

      expect(existsSync(expectedControl.socketPath)).toBe(true);
      expect(existsSync(expectedMcp.socketPath)).toBe(true);

      // Second instance against the same --data-dir fails cleanly with exit 1
      let dupCode: number | string | undefined;
      let dupStderr = "";
      try {
        await execFileAsync(
          tsxBin,
          [cliEntry, "--port", "0", "--data-dir", longDataDir, "--no-scan-thread-markers"],
          {
            timeout: 12_000,
          },
        );
        dupCode = 0;
      } catch (err) {
        const execErr = err as { code?: number | string; stderr?: string };
        dupCode = execErr.code;
        dupStderr = execErr.stderr ?? "";
      }
      expect(dupCode).toBe(1);
      expect(dupStderr).toMatch(/already holds/i);
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveExit();
          return;
        }
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolveExit();
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
  });
});
