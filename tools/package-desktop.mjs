import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { build } from "esbuild";

export const REQUIRED_ACP_BINS = ["claude-agent-acp", "codex-acp"];
export const DESKTOP_BUNDLE_FILES = [
  "server/cli.js",
  "server/askpass-cli.js",
  "server/bridge-cli.js",
  "desktop/main.js",
  "desktop/preload.cjs",
];
export const ESM_REQUIRE_BANNER =
  'import { createRequire as __anyprojectsBannerCreateRequire } from "node:module"; const require = __anyprojectsBannerCreateRequire(import.meta.url);';
const MIN_ADAPTER_NODE_MAJOR = 22;

function quotePosixSingle(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function parseMinNodeMajor(range) {
  if (typeof range !== "string" || range.trim() === "") {
    return MIN_ADAPTER_NODE_MAJOR;
  }
  const branchMajors = [];
  for (const branch of range.split("||")) {
    const trimmed = branch.trim();
    const match = /^(?:>=|>|\^|~|=)?\s*v?(\d+)/.exec(trimmed);
    if (!match) {
      return MIN_ADAPTER_NODE_MAJOR;
    }
    const major = Number.parseInt(match[1], 10);
    branchMajors.push(trimmed.startsWith(">") && !trimmed.startsWith(">=") ? major + 1 : major);
  }
  return branchMajors.length > 0
    ? Math.max(MIN_ADAPTER_NODE_MAJOR, Math.min(...branchMajors))
    : MIN_ADAPTER_NODE_MAJOR;
}

function readRequiredNodeMajor(entryFile, rootDir) {
  let current = path.dirname(entryFile);
  while (isPathInside(rootDir, current)) {
    const pkgJsonPath = path.join(current, "package.json");
    if (existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      return parseMinNodeMajor(pkg?.engines?.node);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return MIN_ADAPTER_NODE_MAJOR;
}

function isPathInside(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function assertCleanSymlinks(rootDir) {
  const realRoot = realpathSync(rootDir);
  const stack = [realRoot];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        const rawTarget = readlinkSync(entryPath);
        if (path.isAbsolute(rawTarget) && process.platform !== "win32") {
          throw new Error(
            `絶対パスのシンボリックリンクは許可されません: ${entryPath} -> ${rawTarget}`,
          );
        }
        const resolved = path.resolve(current, rawTarget);
        if (!isPathInside(realRoot, resolved)) {
          throw new Error(
            `パッケージ外を指すシンボリックリンクを検出しました: ${entryPath} -> ${rawTarget}`,
          );
        }
        if (!existsSync(entryPath)) {
          throw new Error(`壊れたシンボリックリンクを検出しました: ${entryPath} -> ${rawTarget}`);
        }
        const finalTarget = realpathSync(entryPath);
        if (!isPathInside(realRoot, finalTarget)) {
          throw new Error(
            `パッケージ外へ解決されるシンボリックリンクを検出しました: ${entryPath} -> ${finalTarget}`,
          );
        }
      } else if (entry.isDirectory()) {
        stack.push(entryPath);
      }
    }
  }
}

export function windowsAdapterBins(modules) {
  const bin = path.join(modules, ".bin");
  rmSync(bin, { recursive: true, force: true });
  mkdirSync(bin);
  for (const name of REQUIRED_ACP_BINS) {
    const dir = ["@agentclientprotocol", "@zed-industries"]
      .map((scope) => path.join(modules, scope, name))
      .find((folder) => existsSync(path.join(folder, "package.json")));
    if (!dir) throw new Error("ACP パッケージが見つかりません: " + name);
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const entry = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[name];
    if (typeof entry !== "string" || !/^[a-zA-Z0-9._/-]+$/.test(entry))
      throw new Error("不正な ACP bin");
    const target = path.resolve(dir, entry);
    if (
      !isPathInside(dir, target) ||
      !isPathInside(realpathSync(modules), realpathSync(target)) ||
      !statSync(target).isFile()
    )
      throw new Error("不正な ACP bin");
    const script = '"%~dp0' + path.relative(bin, target).replaceAll("/", "\\") + '"';
    const wrapper = [
      "@echo off",
      "setlocal DisableDelayedExpansion",
      'set "NoDefaultCurrentDirectoryInExePath=1"',
      'set "ELECTRON_RUN_AS_NODE=1"',
      '"%~dp0..\\..\\..\\..\\AnyProjects.exe" ' + script + " %*",
      "exit /b %errorlevel%",
      "",
    ].join("\r\n");
    writeFileSync(path.join(bin, name + ".cmd"), wrapper);
  }
}

function stageAcpAdapters(run, tmpDir, appDir, platform) {
  const deployDir = path.join(tmpDir, "acp-adapters");
  run(
    "pnpm",
    "--filter",
    "@anyprojects/acp-adapters",
    platform === "win32"
      ? "--config.node-linker=hoisted"
      : "--config.prefer-symlinked-executables=true",
    "deploy",
    "--prod",
    "--legacy",
    deployDir,
  );
  const deployedNodeModules = path.join(deployDir, "node_modules");
  // Drop pnpm host-path metadata and workspace links already bundled into server/cli.js.
  rmSync(path.join(deployedNodeModules, ".modules.yaml"), { force: true });
  rmSync(path.join(deployedNodeModules, "@anyprojects"), { recursive: true, force: true });
  rmSync(path.join(deployedNodeModules, "better-sqlite3"), { recursive: true, force: true });
  const pnpmDir = path.join(deployedNodeModules, ".pnpm");
  if (existsSync(pnpmDir)) {
    rmSync(path.join(pnpmDir, "node_modules", "@anyprojects"), { recursive: true, force: true });
    for (const entry of readdirSync(pnpmDir)) {
      if (entry.startsWith("@anyprojects+")) {
        rmSync(path.join(pnpmDir, entry), { recursive: true, force: true });
      }
    }
  }

  if (platform === "win32") {
    windowsAdapterBins(deployedNodeModules);
    assertCleanSymlinks(deployedNodeModules);
    // 展開先で無効になる pnpm ジャンクションを実体化する。
    cpSync(deployedNodeModules, path.join(appDir, "node_modules"), {
      recursive: true,
      dereference: true,
    });
    return;
  }
  const binDir = path.join(deployedNodeModules, ".bin");
  if (!existsSync(binDir)) {
    throw new Error(`ACP アダプタの .bin ディレクトリが見つかりません: ${binDir}`);
  }
  const realNodeModules = realpathSync(deployedNodeModules);
  const realBinDir = realpathSync(binDir);
  const requiredSet = new Set(REQUIRED_ACP_BINS);
  for (const existing of readdirSync(binDir)) {
    if (!requiredSet.has(existing)) {
      rmSync(path.join(binDir, existing), { recursive: true, force: true });
    }
  }
  for (const binName of REQUIRED_ACP_BINS) {
    const binPath = path.join(binDir, binName);
    if (!existsSync(binPath)) {
      throw new Error(`ACP アダプタ実行ファイルが見つかりません: ${binPath}`);
    }
    if (!lstatSync(binPath).isSymbolicLink()) {
      throw new Error(`ACP アダプタ .bin エントリがシンボリックリンクではありません: ${binPath}`);
    }
    const realTarget = realpathSync(binPath);
    if (
      !isPathInside(realNodeModules, realTarget) ||
      isPathInside(realBinDir, realTarget) ||
      !statSync(realTarget).isFile()
    ) {
      throw new Error(`ACP アダプタの解決先が不正です: ${binPath} -> ${realTarget}`);
    }
    const minNodeMajor = readRequiredNodeMajor(realTarget, realNodeModules);
    const rawTarget = readlinkSync(binPath);
    const relEntry = path.isAbsolute(rawTarget) ? path.relative(realBinDir, realTarget) : rawTarget;
    rmSync(binPath, { force: true });
    const wrapper = [
      "#!/bin/sh",
      "set -eu",
      'basedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      `entry="$basedir"/${quotePosixSingle(relEntry)}`,
      "node_bin=$(command -v node 2>/dev/null || true)",
      'if [ -n "$node_bin" ] && [ -x "$node_bin" ]; then',
      '  node_ver=$("$node_bin" -v 2>/dev/null || true)',
      "  node_major=${node_ver#v}",
      "  node_major=${node_major%%.*}",
      '  case "$node_major" in',
      "    ''|*[!0-9]*) ;;",
      "    *)",
      `      if [ "$node_major" -ge ${minNodeMajor} ]; then`,
      '        exec "$node_bin" "$entry" "$@"',
      "      fi",
      "      ;;",
      "  esac",
      "fi",
      platform === "linux"
        ? 'electron="$basedir/../../../../AnyProjects"'
        : 'electron="$basedir/../../../../MacOS/AnyProjects"',
      'if [ -x "$electron" ]; then',
      '  ELECTRON_RUN_AS_NODE=1 exec "$electron" "$entry" "$@"',
      "fi",
      `echo ${quotePosixSingle(`${binName}: Node.js >=${minNodeMajor} not found on PATH and bundled Electron runtime unavailable`)} >&2`,
      "exit 127",
      "",
    ].join("\n");
    writeFileSync(binPath, wrapper, { mode: 0o755 });
    chmodSync(binPath, 0o755);
  }

  assertCleanSymlinks(deployedNodeModules);
  mkdirSync(appDir, { recursive: true });
  renameSync(deployedNodeModules, path.join(appDir, "node_modules"));
}

export function verifyDesktopBundles(dir, stdio = "inherit") {
  const pkgJsonPath = path.join(dir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    writeFileSync(pkgJsonPath, JSON.stringify({ type: "module" }));
  } else {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    if (pkg.type !== "module") {
      throw new Error(
        `デスクトップバンドル出力先は type="module" である必要があります: ${pkgJsonPath}`,
      );
    }
  }
  for (const file of DESKTOP_BUNDLE_FILES) {
    execFileSync(process.execPath, ["--check", path.join(dir, file)], { stdio });
  }
}

export async function bundleDesktop(dir, rootDir = process.cwd()) {
  const options = {
    bundle: true,
    platform: "node",
    target: "node24",
    external: ["electron", "better-sqlite3"],
    absWorkingDir: rootDir,
  };
  await build({
    ...options,
    entryPoints: {
      "desktop/main": "apps/desktop/src/electron-main.ts",
      "server/cli": "apps/server/src/cli.ts",
      "server/askpass-cli": "apps/mcp-bridge/src/askpass-cli.ts",
      "server/bridge-cli": "apps/mcp-bridge/src/bridge-cli.ts",
    },
    outdir: dir,
    format: "esm",
    banner: {
      js: ESM_REQUIRE_BANNER,
    },
  });
  await build({
    ...options,
    stdin: {
      contents:
        'import { exposeDesktopBridge } from "./apps/desktop/src/preload.ts"; const { contextBridge, ipcRenderer } = require("electron"); exposeDesktopBridge(contextBridge, ipcRenderer);',
      resolveDir: rootDir,
    },
    format: "cjs",
    outfile: path.join(dir, "desktop/preload.cjs"),
  });
  verifyDesktopBundles(dir);
}

export async function stageDesktop(run, tmp, dir, platform, sqliteBinary) {
  const copy = (src, dest) =>
    cpSync(src, path.join(dir, dest), {
      recursive: true,
      dereference: true,
      filter: (file) => !file.endsWith(".map"),
    });
  stageAcpAdapters(run, tmp, dir, platform);
  copy("apps/web/dist", "web");
  if (platform === "win32") {
    copy("apps/mcp-bridge/native-bin/process-shim.exe", "native-bin/process-shim.exe");
    copy(path.join(tmp, "anyprojects-daemon-host.exe"), "native-bin/anyprojects-daemon-host.exe");
  } else {
    copy("apps/mcp-bridge/native-bin/process-shim", "native-bin/process-shim");
    if (platform === "darwin") copy("apps/mcp-bridge/native-bin/peer-pid", "native-bin/peer-pid");
  }
  for (const file of ["package.json", "LICENSE", "lib"]) {
    copy("node_modules/electron-sqlite/" + file, "node_modules/better-sqlite3/" + file);
  }
  copy(
    sqliteBinary,
    platform !== "darwin"
      ? "node_modules/better-sqlite3/build/Release/better_sqlite3.node"
      : "node_modules/better-sqlite3/prebuilds/darwin-arm64.node",
  );
  const { version: pkgVersion } = JSON.parse(readFileSync("apps/desktop/package.json", "utf8"));
  const version = process.env.RELEASE_VERSION?.trim() || pkgVersion;
  await bundleDesktop(dir, process.cwd());
  const hash = createHash("sha256");
  if (platform === "darwin") hash.update(readFileSync("apps/mcp-bridge/native/peer-pid.c")).update("\0");
  if (platform === "linux") hash.update(version).update("\0").update(process.arch).update("\0");
  if (platform === "win32") {
    for (const value of [platform, version, process.arch]) hash.update(value).update("\0");
    for (const file of [
      "apps/desktop/native/win-daemon-host.c",
      "apps/mcp-bridge/native/process-shim-win.c",
      "pnpm-lock.yaml",
      "tools/package-win.mjs",
      "tools/package-desktop.mjs",
    ])
      hash.update(readFileSync(file)).update("\0");
  }
  const webFiles = readdirSync(path.join(dir, "web"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
  for (const file of [...DESKTOP_BUNDLE_FILES, ...webFiles]) {
    hash.update(file).update("\0");
    hash.update(
      createHash("sha256")
        .update(readFileSync(path.join(dir, file)))
        .digest(),
    );
  }
  let prefix = "";
  try {
    prefix =
      execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { encoding: "utf8" }).trim() + "-";
  } catch {
    // ソースアーカイブからのビルドでは成果物だけを使う。
  }
  const buildId = prefix + hash.digest("hex").slice(0, 12);
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "anyprojects",
      version,
      buildId,
      type: "module",
      main: "desktop/main.js",
    }),
  );
  return version;
}
