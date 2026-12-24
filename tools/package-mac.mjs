import { assertCleanSymlinks, REQUIRED_ACP_BINS, stageDesktop } from "./package-desktop.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  accessSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { packager } from "@electron/packager";
import {
  auditSignedMachOBinaries,
  hasAllowJitEntitlement,
  parseDeveloperIdSignatureInfo,
  resolveBinarySigningAction,
} from "../apps/desktop/src/mac-signing-policy.ts";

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
  const helper = path.join(packagedAppDir, "server", "askpass-cli.js");
  const invalid = spawnSync(path.join(app, "Contents", "MacOS", "AnyProjects"), [helper, helper], {
    env: { ELECTRON_RUN_AS_NODE: "1" },
    timeout: 10000,
    encoding: "utf8",
  });
  if (invalid.status !== 1 || invalid.stdout || invalid.stderr)
    throw new Error("askpass-cli の不正ディレクトリ検査に失敗しました");
  const peer = spawnSync(path.join(packagedAppDir, "native-bin", "peer-pid"), [], {
    timeout: 10000,
    encoding: "utf8",
  });
  if (peer.status !== 1 || peer.stdout || peer.stderr)
    throw new Error("peer-pid の不正な記述子の検査に失敗しました");
  const serverHelp = execFileSync(
    path.join(app, "Contents", "MacOS", "AnyProjects"),
    [path.join(packagedAppDir, "server", "cli.js"), "--help"],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  if (!serverHelp.includes("AnyProjects server")) {
    throw new Error(`server/cli.js --help の実行に失敗しました: ${serverHelp}`);
  }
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
try {
  const version = await stageDesktop(run, tmp, dir, "darwin", "node_modules/electron-sqlite/prebuilds/darwin-arm64.node");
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
