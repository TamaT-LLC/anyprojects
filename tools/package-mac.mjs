import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  accessSync,
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { packager } from "@electron/packager";
import { build } from "esbuild";
import {
  auditSignedMachOBinaries,
  hasAllowJitEntitlement,
  parseDeveloperIdSignatureInfo,
  resolveBinarySigningAction,
} from "../apps/desktop/src/mac-signing-policy.ts";

const REQUIRED_ACP_BINS = ["claude-agent-acp", "codex-acp"];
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

function assertCleanSymlinks(rootDir) {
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

function stageAcpAdapters(run, tmpDir, appDir) {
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
      'electron="$basedir/../../../../MacOS/AnyProjects"',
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

function isSignableSlice(header) {
  const magic = header.readUInt32BE();
  const little = magic === 0xcefaedfe || magic === 0xcffaedfe;
  if (!little && magic !== 0xfeedface && magic !== 0xfeedfacf) return false;
  const type = little ? header.readUInt32LE(12) : header.readUInt32BE(12);
  return type !== 1 && type !== 10; // MH_OBJECT と MH_DSYM は署名対象外。
}

function isSignableMachO(file) {
  const header = Buffer.alloc(16);
  const fd = openSync(file, "r");
  try {
    if (readSync(fd, header) !== header.length) return false;
    const magic = header.readUInt32BE();
    const fat64 = magic === 0xcafebabf || magic === 0xbfbafeca;
    if (!fat64 && magic !== 0xcafebabe && magic !== 0xbebafeca) return isSignableSlice(header);

    // Java の class ファイルも CAFEBABE で始まるが、続く 4 バイトはバージョン番号。
    const little = magic === 0xbebafeca || magic === 0xbfbafeca;
    const count = little ? header.readUInt32LE(4) : header.readUInt32BE(4);
    if (count < 1 || count > 8) return false;

    // fat_arch / fat_arch_64 の offset から各スライスの Mach-O ヘッダーを読む。
    const arch = Buffer.alloc(fat64 ? 32 : 20);
    for (let i = 0; i < count; i++) {
      if (readSync(fd, arch, 0, arch.length, 8 + i * arch.length) !== arch.length) return false;
      const offset = fat64
        ? Number(little ? arch.readBigUInt64LE(8) : arch.readBigUInt64BE(8))
        : little
          ? arch.readUInt32LE(8)
          : arch.readUInt32BE(8);
      if (
        Number.isSafeInteger(offset) &&
        readSync(fd, header, 0, header.length, offset) === header.length &&
        isSignableSlice(header)
      ) {
        return true;
      }
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

function discoverCode(app) {
  const binaries = [];
  const bundles = [];
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const entry = path.join(dir, name);
      const stat = lstatSync(entry);
      if (stat.isDirectory()) {
        if (name.endsWith(".app") || name.endsWith(".framework")) bundles.push(entry);
        walk(entry);
      } else if (stat.isFile() && isSignableMachO(entry)) {
        binaries.push(entry);
      }
    }
  }
  walk(app);
  const deepestFirst = (a, b) => b.split(path.sep).length - a.split(path.sep).length;
  return {
    binaries: binaries.sort(deepestFirst),
    bundles: bundles.sort(deepestFirst),
  };
}

function signDeveloperId(app, identity, entitlements, { binaries, bundles }) {
  const flags = ["--force", "--options", "runtime", "--timestamp"];
  const sign = (target, ...options) =>
    run("codesign", ...flags, ...options, "--sign", identity, target);
  let preservedVendorCount = 0;
  let signedWithEntitlementsCount = 0;
  let signedPlainCount = 0;
  // バンドルの主実行ファイルはバンドルごと署名する。
  // node_modules 内の有効なベンダー Developer ID 実行ファイルは TeamIdentifier と JIT entitlement を保持する。
  for (const file of binaries) {
    const action = resolveBinarySigningAction(app, file);
    if (action === "skip_bundle_main") continue;
    if (action === "preserve_vendor") {
      preservedVendorCount += 1;
      continue;
    }
    if (action === "sign_with_entitlements") {
      sign(file, "--entitlements", entitlements);
      signedWithEntitlementsCount += 1;
      continue;
    }
    sign(file);
    signedPlainCount += 1;
  }
  for (const bundle of bundles) {
    if (bundle.endsWith(".app")) sign(bundle, "--entitlements", entitlements);
    else sign(bundle);
  }
  sign(app, "--entitlements", entitlements);
  console.log(
    `Developer ID 署名完了 (signed=${signedPlainCount}, vendor-signed-with-entitlements=${signedWithEntitlementsCount}, vendor-preserved=${preservedVendorCount}, bundles=${bundles.length + 1})`,
  );
}

function signAdHoc(app, { binaries, bundles }) {
  const sign = (target) => run("codesign", "--force", "--sign", "-", target);
  let preservedVendorCount = 0;
  for (const file of binaries) {
    const action = resolveBinarySigningAction(app, file);
    if (action === "skip_bundle_main") continue;
    if (action === "preserve_vendor") {
      preservedVendorCount += 1;
      continue;
    }
    sign(file);
  }
  for (const bundle of bundles) {
    sign(bundle);
  }
  sign(app);
  console.log(`Ad-hoc 署名完了 (vendor-preserved=${preservedVendorCount}, bundles=${bundles.length + 1})`);
}

function auditSignatures(app, binaries) {
  const summary = auditSignedMachOBinaries(app, binaries);
  const vendorDetail =
    summary.vendorTeams.length > 0 ? ` [${summary.vendorTeams.join(", ")}]` : "";
  console.log(
    `Mach-O ${summary.totalCount} 件の署名を確認しました (first-party=${summary.firstPartyCount} [TeamIdentifier=${summary.appTeam}], vendor-preserved=${summary.preservedVendorCount}${vendorDetail}, timestamp, runtime)`,
  );
}

function findPackagedVendorBinaries(nodeModulesDir, names) {
  const targetNames = new Set(names);
  const found = [];
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const entry = path.join(dir, name);
      const stat = lstatSync(entry);
      if (stat.isDirectory()) {
        walk(entry);
      } else if (stat.isFile() && targetNames.has(name) && isSignableMachO(entry)) {
        found.push(entry);
      }
    }
  }
  if (existsSync(nodeModulesDir)) {
    walk(nodeModulesDir);
  }
  return found.sort();
}

async function smokeTest(app, packagedAppDir, { requireHardenedRuntime = false } = {}) {
  const sqlite = path.resolve(packagedAppDir, "node_modules", "better-sqlite3");
  const script = `
    const Database = require(process.argv[1]);
    const db = new Database(":memory:");
    const row = db.prepare("SELECT 42 AS ok").get();
    if (row.ok !== 42) process.exit(1);
    db.close();
  `;
  execFileSync(path.join(app, "Contents", "MacOS", "AnyProjects"), ["-e", script, sqlite], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: "inherit",
    timeout: 30000,
  });
  const shim = path.join(packagedAppDir, "native-bin", "process-shim");
  const child = spawn(shim, ["--lifeline-fd", "3", "--", "/usr/bin/true"], {
    stdio: ["ignore", "inherit", "inherit", "pipe"],
    timeout: 10000,
  });
  const [code, signal] = await once(child, "exit");
  if (code !== 0) throw new Error(`process-shim の実行に失敗しました: ${signal ?? code}`);

  const vendorBins = findPackagedVendorBinaries(path.join(packagedAppDir, "node_modules"), [
    "codex-code-mode-host",
    "claude",
  ]);
  const foundNames = new Set(vendorBins.map((bin) => path.basename(bin)));
  for (const requiredName of ["codex-code-mode-host", "claude"]) {
    if (!foundNames.has(requiredName)) {
      throw new Error(
        `パッケージ内に必須ベンダーネイティブバイナリが見つかりません: ${requiredName}`,
      );
    }
  }
  let checkedEntitlementCount = 0;
  for (const bin of vendorBins) {
    const inspect = spawnSync("codesign", ["-dv", "--verbose=2", bin], {
      encoding: "utf8",
    });
    if (inspect.error) throw inspect.error;
    const hasRuntime =
      inspect.status === 0 && parseDeveloperIdSignatureInfo(inspect.stderr ?? "").hasRuntimeFlag;
    if (!requireHardenedRuntime && !hasRuntime) {
      continue;
    }
    const ent = spawnSync("codesign", ["-d", "--entitlements", "-", "--xml", bin], {
      encoding: "utf8",
    });
    if (ent.error) throw ent.error;
    if (ent.status !== 0 || !hasAllowJitEntitlement(ent.stdout ?? "")) {
      throw new Error(
        `ベンダーバイナリに com.apple.security.cs.allow-jit が保持されていません: ${bin}\n${ent.stdout ?? ""}\n${ent.stderr ?? ""}`,
      );
    }
    checkedEntitlementCount += 1;
  }

  const claudeAcp = path.join(packagedAppDir, "node_modules", ".bin", "claude-agent-acp");
  const acpCheck = spawnSync(claudeAcp, ["--version"], {
    encoding: "utf8",
    timeout: 15000,
  });
  if (acpCheck.error) throw acpCheck.error;
  if (acpCheck.status !== 0) {
    throw new Error(
      `claude-agent-acp --version の実行に失敗しました (status=${acpCheck.status}): ${acpCheck.stderr ?? ""}`,
    );
  }
  console.log(
    `Electron、better-sqlite3、process-shim、ベンダー JIT entitlement (${checkedEntitlementCount}/${vendorBins.length} 件)、claude-agent-acp の実行を確認しました`,
  );
}

if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error("Apple Silicon の Mac で実行してください");
process.chdir(path.resolve(import.meta.dirname, ".."));
const run = (command, ...args) => execFileSync(command, args, { stdio: "inherit" });
run("pnpm", "--filter", "@anyprojects/mcp-bridge", "build:shim");
run("pnpm", "--filter", "@anyprojects/web", "build");
mkdirSync("build", { recursive: true });
const tmp = mkdtempSync(path.resolve("build/mac-"));
const dir = path.join(tmp, "app");
const copy = (src, dest) =>
  cpSync(src, path.join(dir, dest), {
    recursive: true,
    dereference: true,
    filter: (file) => !file.endsWith(".map"),
  });
try {
  stageAcpAdapters(run, tmp, dir);
  copy("apps/web/dist", "web");
  copy("apps/mcp-bridge/native-bin/process-shim", "native-bin/process-shim");
  for (const file of ["package.json", "LICENSE", "lib", "prebuilds/darwin-arm64.node"]) {
    copy("node_modules/electron-sqlite/" + file, "node_modules/better-sqlite3/" + file);
  }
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
  const webFiles = readdirSync(path.join(dir, "web"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
  for (const file of ["server/cli.js", "desktop/main.js", "desktop/preload.cjs", ...webFiles]) {
    hash.update(file).update("\0");
    hash.update(createHash("sha256").update(readFileSync(path.join(dir, file))).digest());
  }
  let prefix = "";
  try {
    prefix = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { encoding: "utf8" }).trim() + "-";
  } catch {
    // ソースアーカイブからのビルドでは成果物だけを使う。
  }
  const buildId = prefix + hash.digest("hex").slice(0, 12);
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "anyprojects", version, buildId, type: "module", main: "desktop/main.js" }),
  );
  const icons = path.join(tmp, "AnyProjects.iconset");
  mkdirSync(icons);
  for (const n of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      run(
        "sips",
        "-Z",
        String(n * scale),
        "apps/web/public/anyprojects.png",
        "--out",
        path.join(icons, `icon_${n}x${n}${scale === 2 ? "@2x" : ""}.png`),
      );
    }
  }
  const icon = path.join(tmp, "AnyProjects.icns");
  run("iconutil", "-c", "icns", icons, "-o", icon);
  const [output] = await packager({
    dir,
    name: "AnyProjects",
    appBundleId: "com.tamat.anyprojects",
    appVersion: version,
    electronVersion: "44.10.2",
    platform: "darwin",
    arch: "arm64",
    asar: false,
    derefSymlinks: false,
    // A function replaces @electron/packager's default ignores, which otherwise strip node_modules/.bin.
    ignore: (file) => file.endsWith(".map"),
    prune: false,
    icon,
    out: "release",
    overwrite: true,
  });
  const app = path.join(output, "AnyProjects.app");
  const packagedAppDir = path.join(app, "Contents", "Resources", "app");
  assertCleanSymlinks(path.join(packagedAppDir, "node_modules"));
  for (const binName of REQUIRED_ACP_BINS) {
    const packagedBin = path.join(packagedAppDir, "node_modules", ".bin", binName);
    if (!existsSync(packagedBin) || !statSync(packagedBin).isFile()) {
      throw new Error(`パッケージ内に ACP アダプタが見つかりません: ${packagedBin}`);
    }
    accessSync(packagedBin, fsConstants.X_OK);
  }
  const packagedSqlitePrebuild = path.join(
    packagedAppDir,
    "node_modules",
    "better-sqlite3",
    "prebuilds",
    "darwin-arm64.node",
  );
  if (!existsSync(packagedSqlitePrebuild)) {
    throw new Error(
      `パッケージ内に better-sqlite3 prebuild が見つかりません: ${packagedSqlitePrebuild}`,
    );
  }
  const signingIdentity = process.env.APPLE_SIGNING_IDENTITY?.trim() || "";
  const code = discoverCode(app);
  if (signingIdentity) {
    const entitlements =
      process.env.APPLE_ENTITLEMENTS_PATH?.trim() || path.resolve("tools/entitlements.mac.plist");
    signDeveloperId(app, signingIdentity, entitlements, code);
  } else {
    signAdHoc(app, code);
  }
  run("codesign", "--verify", "--deep", "--strict", "--verbose=2", app);
  if (signingIdentity) auditSignatures(app, code.binaries);
  await smokeTest(app, packagedAppDir, { requireHardenedRuntime: Boolean(signingIdentity) });
  console.log(app);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
