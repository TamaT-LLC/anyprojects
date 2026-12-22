import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { packager } from "@electron/packager";
import { assertCleanSymlinks, stageDesktop } from "./package-desktop.mjs";

const electronVersion = "44.10.2";
export function windowsOptions(args) {
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      arch: { type: "string", default: process.arch },
      "skip-installer": { type: "boolean" },
    },
  });
  if (!["x64", "arm64"].includes(values.arch)) throw new Error("Unsupported Windows architecture");
  return { arch: values.arch, installer: !values["skip-installer"] };
}
export function installerScript(version, arch) {
  if (!/^[0-9][a-zA-Z0-9.+-]*$/.test(version)) throw new Error("Invalid release version");
  return [
    "[Setup]",
    "AppId=com.tamat.anyprojects",
    "AppName=AnyProjects",
    "AppVersion=" + version,
    "PrivilegesRequired=lowest",
    "DefaultDirName={localappdata}\\Programs\\AnyProjects",
    "DisableProgramGroupPage=yes",
    "UninstallDisplayIcon={app}\\AnyProjects.exe",
    "ArchitecturesAllowed=" + (arch === "arm64" ? "arm64" : "x64compatible"),
    "OutputBaseFilename=AnyProjects-" + version + "-win32-" + arch + "-setup",
    "Compression=lzma2",
    "SolidCompression=yes",
    "[Tasks]",
    'Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked',
    "[Files]",
    'Source: "AnyProjects\\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion',
    "[Icons]",
    'Name: "{userprograms}\\AnyProjects"; Filename: "{app}\\AnyProjects.exe"; AppUserModelID: "com.tamat.anyprojects"',
    'Name: "{userdesktop}\\AnyProjects"; Filename: "{app}\\AnyProjects.exe"; Tasks: desktopicon',
    "[UninstallRun]",
    'Filename: "{sys}\\schtasks.exe"; Parameters: "/End /TN ""AnyProjects\\Daemon"""; Flags: runhidden waituntilterminated',
    'Filename: "{sys}\\schtasks.exe"; Parameters: "/Delete /TN ""AnyProjects\\Daemon"" /F"; Flags: runhidden waituntilterminated',
    "",
  ].join("\r\n");
}

function run(file, ...args) {
  if (file === "pnpm") {
    const pnpm = process.env.npm_execpath;
    if (!pnpm) throw new Error("Run via pnpm package:win");
    return execFileSync(process.execPath, [pnpm, ...args], { stdio: "inherit" });
  }
  return execFileSync(file, args, { stdio: "inherit" });
}
function rebuildSqlite(tmp, arch) {
  const source = realpathSync("node_modules/electron-sqlite");
  const cwd = path.join(tmp, "sqlite");
  for (const entry of ["binding.gyp", "deps", "src", "lib", "package.json"])
    cpSync(path.join(source, entry), path.join(cwd, entry), { recursive: true });
  cpSync(
    realpathSync(path.join(source, "../node-addon-api")),
    path.join(cwd, "node_modules/node-addon-api"),
    { recursive: true },
  );
  const args = [
    "rebuild",
    "--target=" + electronVersion,
    "--arch=" + arch,
    "--dist-url=https://electronjs.org/headers",
  ];
  const gyp = process.env.npm_config_node_gyp;
  if (gyp) execFileSync(process.execPath, [gyp, ...args], { cwd, stdio: "inherit" });
  else run("pnpm", "--dir", cwd, "dlx", "node-gyp@12.1.0", ...args);
  return path.join(cwd, "build/Release/better_sqlite3.node");
}
export function buildHost(tmp) {
  const source = "apps/desktop/native/win-daemon-host.c";
  const exe = path.join(tmp, "anyprojects-daemon-host.exe");
  const failures = [];
  for (const cc of new Set([process.env.CC, "cl", "clang-cl", "gcc", "clang"])) {
    if (!cc) continue;
    try {
      if (/^(clang-)?cl(\.exe)?$/i.test(path.basename(cc)))
        run(
          cc,
          "/nologo",
          "/O2",
          "/W4",
          "/utf-8",
          "/Fo" + exe + ".obj",
          "/Fe" + exe,
          source,
          "shell32.lib",
          "user32.lib",
          "/link",
          "/SUBSYSTEM:WINDOWS",
        );
      else
        run(
          cc,
          "-O2",
          "-Wall",
          "-Wextra",
          "-municode",
          "-mwindows",
          source,
          "-lshell32",
          "-luser32",
          "-o",
          exe,
        );
      return;
    } catch (e) {
      failures.push(e);
    }
  }
  throw new AggregateError(failures, "Windows ホストをビルドできません");
}

export function windowsPackagerOptions({ dir, version, arch, tmp }) {
  return {
    dir,
    name: "AnyProjects",
    executableName: "AnyProjects",
    appVersion: version,
    electronVersion,
    tmpdir: tmp,
    platform: "win32",
    win32metadata: {
      CompanyName: "TamaT, LLC",
      FileDescription: "AnyProjects",
      OriginalFilename: "AnyProjects.exe",
      ProductName: "AnyProjects",
      InternalName: "AnyProjects",
    },
    arch,
    asar: false,
    prune: false,
    out: path.join(tmp, "out"),
  };
}

async function main({ arch, installer }) {
  if (process.platform !== "win32" || process.arch !== arch)
    throw new Error("Run on a matching Windows host");
  process.chdir(path.resolve(import.meta.dirname, ".."));
  if (!existsSync("apps/mcp-bridge/native/process-shim-win.c"))
    throw new Error("Windows process-shim (PR-3a) が必要です");
  run("pnpm", "--filter", "@anyprojects/mcp-bridge", "build:shim");
  run("pnpm", "--filter", "@anyprojects/web", "build");
  mkdirSync("build", { recursive: true });
  mkdirSync("release", { recursive: true });
  const tmp = mkdtempSync(path.resolve("build/win-"));
  try {
    buildHost(tmp);
    const dir = path.join(tmp, "app");
    const version = await stageDesktop(run, tmp, dir, "win32", rebuildSqlite(tmp, arch));
    const script = installerScript(version, arch);
    const [output] = await packager(windowsPackagerOptions({ dir, version, arch, tmp }));
    const root = path.join(tmp, "AnyProjects");
    renameSync(output, root);
    assertCleanSymlinks(root);
    execFileSync(
      path.join(root, "AnyProjects.exe"),
      [path.join(root, "resources", "app", "server", "cli.js"), "--help"],
      {
        cwd: root,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          NoDefaultCurrentDirectoryInExePath: "1",
        },
        stdio: "inherit",
        timeout: 30000,
      },
    );
    const zip = path.resolve("release", "AnyProjects-" + version + "-win32-" + arch + ".zip");
    run(
      path.join(process.env.SystemRoot, "System32/tar.exe"),
      "-a",
      "-cf",
      zip,
      "-C",
      tmp,
      "AnyProjects",
    );
    if (installer) {
      const iss = path.join(tmp, "setup.iss");
      writeFileSync(iss, "\ufeff" + script);
      const iscc = process.env.ISCC ?? "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe";
      if (!existsSync(iscc))
        throw new Error(
          "Inno Setup 6 が必要です。ZIP のみの場合は --skip-installer を使用してください",
        );
      run(iscc, "/O" + path.resolve("release"), iss);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  }
}
if (import.meta.main) await main(windowsOptions(process.argv.slice(2)));
