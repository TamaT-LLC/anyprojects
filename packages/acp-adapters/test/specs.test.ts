import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveWindowsCommand } from "../src/specs.js";

it("npm の bin と標準 shim だけを解決し、ネイティブ実行ファイルを優先する", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "cli test ")));
  try {
    const prefix = join(tmp, "npm");
    const pkg = join(prefix, "node_modules", "@zed-industries", "codex-acp");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ bin: { "codex-acp": "index.js" } }));
    const script = join(pkg, "index.js");
    writeFileSync(script, "");
    const env = { Path: prefix };
    const expected = {
      command: process.execPath,
      args: [script],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
    expect(resolveWindowsCommand("codex-acp", env, prefix)).toEqual(expected);
    const cmd = join(prefix, "agy.cmd");
    writeFileSync(
      cmd,
      '@echo off\r\nSET "_prog=node"\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@zed-industries\\codex-acp\\index.js" %*\r\n',
    );
    expect(resolveWindowsCommand("agy", env)).toEqual(expected);
    writeFileSync(cmd, 'node "%~dp0\\node_modules\\@zed-industries\\codex-acp\\index.js" %*');
    expect(resolveWindowsCommand("agy", env)).toEqual(expected);
    writeFileSync(cmd, 'echo "%~dp0\\node_modules\\@zed-industries\\codex-acp\\index.js" %*');
    writeFileSync(join(prefix, "agy.bat"), "echo bad");
    writeFileSync(join(prefix, "agy.ps1"), "echo bad");
    expect(resolveWindowsCommand("agy", env)).toBeNull();
    mkdirSync(join(tmp, "outside"));
    writeFileSync(join(tmp, "outside", "test.js"), "");
    symlinkSync(join(tmp, "outside"), join(prefix, "node_modules", "escape"), "junction");
    writeFileSync(cmd, 'node "%~dp0\\node_modules\\escape\\test.js" %*');
    expect(resolveWindowsCommand("agy", env)).toBeNull();
    const exe = join(prefix, "agy.exe");
    writeFileSync(exe, "");
    expect(resolveWindowsCommand("agy", env)).toEqual({ command: exe, args: [] });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

it("npm 経由の起動でメタ文字を展開せず、そのまま渡す", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "npm path ")));
  try {
    const pkg = join(dir, "node_modules", "grok");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      join(pkg, "bin.cjs"),
      "process.stdout.write(JSON.stringify(process.argv.slice(2)))",
    );
    writeFileSync(join(dir, "grok.cmd"), 'node "%~dp0\\node_modules\\grok\\bin.cjs" %*');
    const spec = resolveWindowsCommand("grok", { Path: dir });
    if (!spec) throw new Error("解決失敗");
    const args = ["", "%PATH%", "&", "^", "with space", "末尾\\"];
    const out = execFileSync(spec.command, [...spec.args, ...args], {
      windowsHide: true,
      env: { ...process.env, ...spec.env },
      encoding: "utf8",
    });
    expect(JSON.parse(out)).toEqual(args);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
