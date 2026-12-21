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
        if (path.isAbsolute(rawTarget)) {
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

function stageAcpAdapters(run, tmpDir, appDir, platform) {
  const deployDir = path.join(tmpDir, "acp-adapters");
  run(
    "pnpm",
    "--filter",
    "@anyprojects/acp-adapters",
    "--config.prefer-symlinked-executables=true",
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

export async function stageDesktop(run, tmp, dir, platform, sqliteBinary) {
  const copy = (src, dest) =>
    cpSync(src, path.join(dir, dest), {
      recursive: true,
      dereference: true,
      filter: (file) => !file.endsWith(".map"),
    });
  stageAcpAdapters(run, tmp, dir, platform);
  copy("apps/web/dist", "web");
  copy("apps/mcp-bridge/native-bin/process-shim", "native-bin/process-shim");
  for (const file of ["package.json", "LICENSE", "lib"]) {
    copy("node_modules/electron-sqlite/" + file, "node_modules/better-sqlite3/" + file);
  }
  copy(
    sqliteBinary,
    platform === "linux"
      ? "node_modules/better-sqlite3/build/Release/better_sqlite3.node"
      : "node_modules/better-sqlite3/prebuilds/darwin-arm64.node",
  );
  const { version: pkgVersion } = JSON.parse(readFileSync("apps/desktop/package.json", "utf8"));
  const version = process.env.RELEASE_VERSION?.trim() || pkgVersion;
  const options = {
    bundle: true,
    platform: "node",
    target: "node24",
    external: ["electron", "better-sqlite3"],
  };
  await build({
    ...options,
    entryPoints: {
      "desktop/main": "apps/desktop/src/electron-main.ts",
      "server/cli": "apps/server/src/cli.ts",
      "server/bridge-cli": "apps/mcp-bridge/src/bridge-cli.ts",
    },
    outdir: dir,
    format: "esm",
    banner: {
      js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);',
    },
  });
  await build({
    ...options,
    stdin: {
      contents:
        'import { exposeDesktopBridge } from "./apps/desktop/src/preload.ts"; const { contextBridge, ipcRenderer } = require("electron"); exposeDesktopBridge(contextBridge, ipcRenderer);',
      resolveDir: process.cwd(),
    },
    format: "cjs",
    outfile: path.join(dir, "desktop/preload.cjs"),
  });
  const hash = createHash("sha256");
  if (platform === "linux") hash.update(version).update("\0").update(process.arch).update("\0");
  const webFiles = readdirSync(path.join(dir, "web"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
  for (const file of ["server/cli.js", "desktop/main.js", "desktop/preload.cjs", ...webFiles]) {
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
