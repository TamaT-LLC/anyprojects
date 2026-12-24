import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
  bundleDesktop,
  DESKTOP_BUNDLE_FILES,
  ESM_REQUIRE_BANNER,
  verifyDesktopBundles,
} from "./package-desktop.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

test("ESM require バナーはモジュール内の createRequire / require 宣言と衝突しない", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "anyprojects-banner-"));
  try {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    const outfile = path.join(dir, "entry.js");
    await build({
      stdin: {
        contents: [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          'const fs = require("node:fs");',
          "if (typeof fs.existsSync !== 'function') process.exit(1);",
        ].join("\n"),
        resolveDir: repoRoot,
        loader: "ts",
      },
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      banner: { js: ESM_REQUIRE_BANNER },
      outfile,
    });
    execFileSync(process.execPath, ["--check", outfile], { stdio: "inherit" });
    execFileSync(process.execPath, [outfile], { stdio: "inherit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyDesktopBundles は .js を ESM スコープで検査し二重宣言や strict 違反を検出する", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "anyprojects-verify-bundles-"));
  try {
    mkdirSync(path.join(dir, "server"), { recursive: true });
    mkdirSync(path.join(dir, "desktop"), { recursive: true });
    const resetValid = () => {
      for (const file of DESKTOP_BUNDLE_FILES) {
        writeFileSync(
          path.join(dir, file),
          file.endsWith(".cjs") ? "module.exports = {};\n" : "export const ok = 1;\n",
        );
      }
    };

    resetValid();
    verifyDesktopBundles(dir, "pipe");

    writeFileSync(
      path.join(dir, "server/bridge-cli.js"),
      'import { createRequire } from "node:module";\nimport { createRequire } from "node:module";\n',
    );
    assert.throws(() => verifyDesktopBundles(dir, "pipe"));

    resetValid();
    writeFileSync(path.join(dir, "desktop/main.js"), "const implements = 1;\n");
    assert.throws(() => verifyDesktopBundles(dir, "pipe"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("デスクトップ同梱バンドル一式が構文エラーなく生成され server/cli.js --help が起動できる", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "anyprojects-desktop-bundle-"));
  try {
    await bundleDesktop(dir, repoRoot);
    for (const file of DESKTOP_BUNDLE_FILES) {
      assert.ok(existsSync(path.join(dir, file)), `missing bundle: ${file}`);
    }
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "anyprojects", version: "0.0.0-test", type: "module" }),
    );
    const helper = path.join(dir, "server/askpass-cli.js");
    const invalid = spawnSync(process.execPath, [helper, helper], {
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout + invalid.stderr, "");
    const sqliteStubDir = path.join(dir, "node_modules", "better-sqlite3");
    mkdirSync(sqliteStubDir, { recursive: true });
    writeFileSync(
      path.join(sqliteStubDir, "package.json"),
      JSON.stringify({ name: "better-sqlite3", version: "0.0.0", type: "module", main: "index.js" }),
    );
    writeFileSync(path.join(sqliteStubDir, "index.js"), "export default class Database {}\n");
    const output = execFileSync(process.execPath, [path.join(dir, "server/cli.js"), "--help"], {
      encoding: "utf8",
    });
    assert.match(output, /^AnyProjects server\b/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
