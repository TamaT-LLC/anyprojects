import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { appRun, linuxOptions } from "./package-linux.mjs";

test("Linux packaging targets", () => {
  assert.deepEqual(linuxOptions(["--", "--arch", "arm64"]), { arch: "arm64", appImage: true });
  assert.deepEqual(linuxOptions(["--arch", "x64", "--skip-appimage"]), { arch: "x64", appImage: false });
  assert.throws(() => linuxOptions(["--arch", "ia32"]));
});

test("AppRun preserves daemon arguments in paths with spaces", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "app run "));
  try {
    writeFileSync(path.join(dir, "AppRun"), appRun, { mode: 0o755 });
    writeFileSync(path.join(dir, "AnyProjects"), '#!/bin/sh\nprintf "%s\\n" "$ELECTRON_RUN_AS_NODE" "$@"\n', { mode: 0o755 });
    const args = ["--anyprojects-daemon", "--data-dir", "/some dir", "--port", "1234"];
    const result = execFileSync(path.join(dir, "AppRun"), args, { encoding: "utf8" });
    assert.deepEqual(result.trim().split("\n"), ["1", path.join(dir, "resources/app/desktop/main.js"), ...args]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
