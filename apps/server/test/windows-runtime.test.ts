import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { daemonEndpointsPath, parseDaemonEndpoints } from "@anyprojects/contracts";
import { resolveMcpBridgeLaunchSpec, spawnWithShim } from "@anyprojects/mcp-bridge";
import { expect, it } from "vitest";
import { execGit, gitExecutable } from "../src/git/git-command.js";
import { defaultExecFileRunner } from "../src/git/pr.js";
import { systemTool } from "../src/runtime/windows-tools.js";
import { ensurePrivateDir } from "../src/security/private-dir.js";
import { detectInstalledEngines, startAnyProjectsServer } from "../src/server.js";
import { buildSanitizedSandboxEnv } from "../src/verification/sandbox.js";

const windows = it.runIf(process.platform === "win32");

it("実サーバーと ControlClient・MCP CLI で認証し、Windows の起動ごとにパイプを更新する", async () => {
  const clientModule = "../../desktop/src/control-client.ts";
  const { ControlClient } = await import(clientModule);
  const win = process.platform === "win32";
  const base = await realpath(await mkdtemp(join(tmpdir(), "ap-win-")));
  const dataDir = join(base, "data");
  const manifest = daemonEndpointsPath({ dataDir });
  const paths = new Set<string>();
  try {
    for (let i = 0; i < (win ? 2 : 1); i++) {
      const server = await startAnyProjectsServer({
        dataDir,
        port: 0,
        ...(!win ? { verifyRoot: join(base, "verify") } : {}),
        env: { LOCALAPPDATA: base, NODE_ENV: "test", XDG_RUNTIME_DIR: "" },
      });
      try {
        const record = win
          ? parseDaemonEndpoints(await readFile(manifest, "utf8"))
          : { controlSocketPath: server.controlSockPath, mcpSocketPath: server.mcpSockPath };
        if (!record?.controlSocketPath || !record.mcpSocketPath || !server.udsMcpServer)
          throw new Error("接続先がありません");
        if (win) {
          expect(record).toMatchObject({
            epoch: server.epoch,
            pid: process.pid,
            controlSocketPath: server.controlSockPath,
            mcpSocketPath: server.mcpSockPath,
            tempSocketDir: null,
          });
          expect(record.controlSocketPath).toMatch(
            /^\\\\\.\\pipe\\anyprojects-[0-9a-f]{12}-[0-9a-f]{16}-control$/,
          );
          expect(record.mcpSocketPath).toBe(record.controlSocketPath.replace(/-control$/, "-mcp"));
          paths.add(record.controlSocketPath);
          paths.add(record.mcpSocketPath);
          expect(server.verifyRoot).toBe(
            join(base, "anyprojects-cache", "verify", server.verifyRoot.slice(-16)),
          );
        }
        const client = new ControlClient({ dataDir, socketPath: record.controlSocketPath });
        const wrong = new ControlClient({
          secret: Buffer.alloc(32),
          socketPath: record.controlSocketPath,
        });
        try {
          await expect(client.getStatus()).resolves.toMatchObject({ phase: "running" });
          await expect(wrong.getStatus()).rejects.toThrow();
        } finally {
          await client.close();
          await wrong.close();
        }
        const { token } = server.udsMcpServer.issueCapabilityToken({
          projectId: "p",
          threadId: "t",
          role: "coordinator",
        });
        const spec = resolveMcpBridgeLaunchSpec({
          controlSockPath: record.mcpSocketPath,
          capabilityToken: token,
        });
        const line = await new Promise<string>((resolve, reject) => {
          const child = execFile(
            spec.command,
            spec.args,
            {
              windowsHide: true,
              env: { ...process.env, ...spec.env },
              timeout: 10000,
              encoding: "utf8",
            },
            (err, stdout) => (err ? reject(err) : resolve(stdout)),
          );
          child.stdin?.end('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
        });
        expect(JSON.parse(line).result).toBeDefined();
      } finally {
        await server.shutdown();
      }
      await expect(readFile(manifest)).rejects.toMatchObject({ code: "ENOENT" });
    }
    if (win) expect(paths.size).toBe(4);
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 3 });
  }
});

windows("Path と OS の初期化に必要な環境変数だけを引き継ぎ、拡張子で CLI を判定する", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ap-cli-"));
  try {
    const hostEnv = {
      Path: dir,
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      ComSpec: "cmd.exe",
      PATHEXT: ".EXE",
      USERPROFILE: dir,
      APPDATA: dir,
      LOCALAPPDATA: dir,
      PRIVATE_TOKEN: "private",
    };
    const env = buildSanitizedSandboxEnv({ homeDir: dir, tmpDir: dir, hostEnv });
    expect(env).toMatchObject({
      PATH: dir,
      NoDefaultCurrentDirectoryInExePath: "1",
      SystemRoot: hostEnv.SystemRoot,
      WINDIR: hostEnv.WINDIR,
      ComSpec: "cmd.exe",
      PATHEXT: ".EXE",
      USERPROFILE: dir,
      APPDATA: dir,
      LOCALAPPDATA: dir,
    });
    expect(env.PRIVATE_TOKEN).toBeUndefined();
    await writeFile(join(dir, "agy.com"), "");
    await writeFile(join(dir, "grok.cmd"), "echo bad");
    expect(detectInstalledEngines({ env: hostEnv })).toMatchObject({
      antigravity: true,
      grok: false,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

windows(
  "リポジトリ内の git.exe・git.com を Git 操作、PR とネイティブ shim が起動しない",
  async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "ap-git-decoy-")));
    try {
      for (const name of ["git.exe", "git.com"])
        await copyFile(systemTool("whoami"), join(cwd, name));
      expect(gitExecutable()).toMatch(/^[a-z]:[\\/].*[\\/]git\.(exe|com)$/i);
      await execGit(["init", "--quiet"], { cwd });
      expect((await execGit(["rev-parse", "--is-inside-work-tree"], { cwd })).stdout.trim()).toBe(
        "true",
      );
      expect(
        await defaultExecFileRunner("git", ["rev-parse", "--is-inside-work-tree"], { cwd }),
      ).toMatchObject({ exitCode: 0, stdout: "true" });
      const shim = spawnWithShim({
        command: "git",
        args: ["rev-parse", "--is-inside-work-tree"],
        cwd,
        env: { ...process.env, PATH: `;.;relative;${process.env.PATH}` },
        threadId: "git-decoy",
      });
      try {
        let output = "";
        for await (const chunk of shim.child.stdout) output += chunk;
        expect((await shim.exited).code).toBe(0);
        expect(output.trim()).toBe("true");
      } finally {
        await shim.stop();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  },
);

windows(
  "専用ディレクトリの ACL から親の Users 読み取り権限を外し、ジャンクションを拒否する",
  async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "ap-acl-")));
    const dir = join(base, "data");
    const run = promisify(execFile);
    const icacls = systemTool("icacls");
    try {
      await run(icacls, [base, "/grant", "*S-1-5-32-545:(OI)(CI)R"], { windowsHide: true });
      await ensurePrivateDir(dir);
      const acl = join(base, "acl.txt");
      await run(icacls, [dir, "/save", acl], { windowsHide: true });
      const dacl = (await readFile(acl, "utf16le")).split(/\r?\n/)[1];
      expect(dacl).toContain("D:P");
      expect(dacl).not.toMatch(/;;;(?:BU|WD|AU|S-1-5-32-545)\)/);
      expect(dacl?.match(/\(A;/g)).toHaveLength(3);
      const alias = join(base, "alias");
      await symlink(dir, alias, "junction");
      await expect(ensurePrivateDir(alias)).rejects.toThrow("リンク");
      await ensurePrivateDir(alias, { allowTrustedSymlinkLeaf: true });
    } finally {
      await rm(base, { recursive: true, force: true, maxRetries: 3 });
    }
  },
);
