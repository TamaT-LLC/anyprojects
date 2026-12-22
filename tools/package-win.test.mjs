import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { windowsOptions, installerScript } from "./package-win.mjs";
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
test("ACP パッケージの bin を維持し、Node と同梱 Electron に対応する", () => {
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
        "node.exe",
        ">= 22",
        "ELECTRON_RUN_AS_NODE=1",
        "AnyProjects.exe",
        name + "\\main.js",
        "%*",
      ])
        assert.ok(script.includes(part));
      assert.ok(!script.includes(modules));
    }
  } finally {
    rmSync(modules, { recursive: true, force: true });
  }
});
