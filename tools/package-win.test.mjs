import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildHost,
  installerScript,
  windowsOptions,
  windowsPackagerOptions,
} from "./package-win.mjs";
import { windowsAdapterBins, REQUIRED_ACP_BINS } from "./package-desktop.mjs";

test("Windows の対象とユーザー別セットアップ", () => {
  assert.deepEqual(windowsOptions(["--", "--arch", "x64"]), { arch: "x64", installer: true });
  assert.deepEqual(windowsOptions(["--arch", "arm64", "--skip-installer"]), {
    arch: "arm64",
    installer: false,
  });
  assert.throws(() => windowsOptions(["--arch", "ia32"]));
  assert.throws(() => installerScript("1\n[Run]", "x64"));
  const iss = installerScript("1.2.3", "x64");
  const end = iss.indexOf('/End /TN ""AnyProjects\\Daemon""');
  assert.ok(end > 0 && end < iss.indexOf('/Delete /TN ""AnyProjects\\Daemon"" /F'));
  for (const expected of [
    "PrivilegesRequired=lowest",
    "{localappdata}\\Programs\\AnyProjects",
    "AnyProjects-1.2.3-win32-x64-setup",
    "[UninstallRun]",
    '""AnyProjects\\Daemon""',
    "{userprograms}",
    "{userdesktop}",
  ])
    assert.ok(iss.includes(expected));
});

test("Windows の実行ファイル情報は package.json の author に依存しない", async () => {
  const { getMetadataFromPackageJSON } = await import(
    new URL("./infer.js", import.meta.resolve("@electron/packager"))
  );
  const tmp = mkdtempSync(path.join(tmpdir(), "win metadata "));
  try {
    const opts = windowsPackagerOptions({ dir: tmp, version: "1.2.3", arch: "x64", tmp });
    assert.deepEqual(await getMetadataFromPackageJSON(["win32"], opts, tmp), {});
    assert.deepEqual(opts.win32metadata, {
      CompanyName: "TamaT, LLC",
      FileDescription: "AnyProjects",
      OriginalFilename: "AnyProjects.exe",
      ProductName: "AnyProjects",
      InternalName: "AnyProjects",
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ACP パッケージの bin を維持し、同梱 Electron だけで起動する", () => {
  const modules = mkdtempSync(path.join(tmpdir(), "win adapters "));
  try {
    for (const name of REQUIRED_ACP_BINS) {
      const dir = path.join(
        modules,
        name === "codex-acp" ? "@zed-industries" : "@agentclientprotocol",
        name,
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ bin: { [name]: "main.js" } }));
      writeFileSync(path.join(dir, "main.js"), "code");
    }
    windowsAdapterBins(modules);
    for (const name of REQUIRED_ACP_BINS) {
      const script = readFileSync(path.join(modules, ".bin", name + ".cmd"), "utf8");
      for (const part of [
        "NoDefaultCurrentDirectoryInExePath=1",
        "ELECTRON_RUN_AS_NODE=1",
        "AnyProjects.exe",
        name + "\\main.js",
        "%*",
      ])
        assert.ok(script.includes(part));
      assert.doesNotMatch(script, /\b(?:node|where)(?:\.exe)?\b/i);
      assert.ok(script.includes('"%~dp0..\\..\\..\\..\\AnyProjects.exe"'));
      assert.ok(
        script.indexOf("NoDefaultCurrentDirectoryInExePath=1") < script.indexOf("AnyProjects.exe"),
      );
      assert.ok(!script.includes(modules));
    }
  } finally {
    rmSync(modules, { recursive: true, force: true });
  }
});

test("Windows ホストは正常終了と連続クラッシュを区別する", {
  skip: process.platform !== "win32",
}, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "daemon host "));
  try {
    buildHost(dir);
    mkdirSync(path.join(dir, "logs"));
    const envFile = path.join(dir, "daemon.env");
    const entry = path.join(dir, "child.cjs");
    writeFileSync(
      entry,
      [
        'const fs = require("node:fs");',
        'fs.appendFileSync("attempts", "x");',
        "console.log(process.env.NoDefaultCurrentDirectoryInExePath);",
        "console.error(process.env.ELECTRON_RUN_AS_NODE);",
        'process.exitCode = fs.statSync("attempts").size === Number(process.env.CLEAN_AT) ? 0 : 17;',
      ].join("\n"),
    );
    for (const [cleanAt, attempts, status] of [
      [4, 4, 0],
      [0, 10, 17],
    ]) {
      writeFileSync(path.join(dir, "attempts"), "");
      writeFileSync(
        envFile,
        "NoDefaultCurrentDirectoryInExePath=0\nELECTRON_RUN_AS_NODE=0\nCLEAN_AT=" + cleanAt + "\n",
      );
      const result = spawnSync(
        path.join(dir, "anyprojects-daemon-host.exe"),
        ["--env-file", envFile, process.execPath, entry, dir, "0"],
        { windowsHide: true, timeout: 60000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, status);
      assert.equal(readFileSync(path.join(dir, "attempts"), "utf8"), "x".repeat(attempts));
    }
    for (const channel of ["out", "err"]) {
      const lines = readFileSync(path.join(dir, "logs", "server." + channel + ".log"), "utf8");
      assert.deepEqual(lines.trim().split(/\r?\n/), Array(14).fill("1"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});
