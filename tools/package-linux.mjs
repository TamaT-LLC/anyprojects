import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { packager } from "@electron/packager";
import { packageDeb } from "./package-deb.mjs";
import { assertCleanSymlinks, stageDesktop } from "./package-desktop.mjs";

const electronVersion = "44.10.2";

export function linuxOptions(args) {
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      arch: { type: "string", default: process.arch },
      "skip-appimage": { type: "boolean" },
    },
  });
  if (!["x64", "arm64"].includes(values.arch)) throw new Error("Unsupported Linux architecture");
  return { arch: values.arch, appImage: !values["skip-appimage"] };
}

export const appRun = `#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$root/AnyProjects" "$@"
`;

function rebuildSqlite(tmp, arch) {
  const source = realpathSync("node_modules/electron-sqlite");
  const cwd = path.join(tmp, "sqlite");
  for (const entry of ["binding.gyp", "deps", "src", "lib", "package.json"]) {
    cpSync(path.join(source, entry), path.join(cwd, entry), { recursive: true });
  }
  cpSync(
    realpathSync(path.join(source, "../node-addon-api")),
    path.join(cwd, "node_modules/node-addon-api"),
    { recursive: true },
  );
  execFileSync(
    "npm",
    [
      "exec",
      "--yes",
      "--package=node-gyp@11.5.0",
      "--",
      "node-gyp",
      "rebuild",
      "--target=" + electronVersion,
      "--arch=" + arch,
      "--dist-url=https://electronjs.org/headers",
    ],
    { cwd, stdio: "inherit" },
  );
  return path.join(cwd, "build/Release/better_sqlite3.node");
}

async function main({ arch, appImage }) {
  if (process.platform !== "linux" || process.arch !== arch)
    throw new Error("Run on a matching Linux host");
  process.chdir(path.resolve(import.meta.dirname, ".."));
  const run = (file, ...args) => execFileSync(file, args, { stdio: "inherit" });
  run("pnpm", "--filter", "@anyprojects/mcp-bridge", "build:shim");
  run("pnpm", "--filter", "@anyprojects/web", "build");
  mkdirSync("build", { recursive: true });
  mkdirSync("release", { recursive: true });
  const tmp = mkdtempSync(path.resolve("build/linux-"));
  try {
    const dir = path.join(tmp, "app");
    const native = mkdtempSync(path.join(tmpdir(), "anyprojects-sqlite-"));
    let version;
    try {
      version = await stageDesktop(run, tmp, dir, "linux", rebuildSqlite(native, arch));
    } finally {
      rmSync(native, { recursive: true, force: true });
    }
    if (!/^[0-9][a-zA-Z0-9.+-]*$/.test(version)) throw new Error("Invalid release version");
    const [output] = await packager({
      dir,
      name: "AnyProjects",
      executableName: "AnyProjects",
      appVersion: version,
      electronVersion,
      tmpdir: tmp,
      platform: "linux",
      arch,
      asar: false,
      derefSymlinks: false,
      ignore: (file) => file.endsWith(".map"),
      prune: false,
      out: path.join(tmp, "out"),
    });
    const root = path.join(tmp, "AnyProjects");
    renameSync(output, root);
    writeFileSync(path.join(root, "AppRun"), appRun, { mode: 0o755 });
    writeFileSync(
      path.join(root, "anyprojects.desktop"),
      `[Desktop Entry]
Type=Application
Name=AnyProjects
Exec=AnyProjects
Icon=anyprojects
Categories=Development;
Terminal=false
`,
    );
    run(
      "convert",
      "apps/web/public/anyprojects.png",
      "-resize",
      "512x512",
      path.join(root, "anyprojects.png"),
    );
    assertCleanSymlinks(root);
    accessSync(path.join(root, "resources/app/native-bin/process-shim"), constants.X_OK);
    execFileSync(
      path.join(root, "AnyProjects"),
      [
        "-e",
        'const db = require("./resources/app/node_modules/better-sqlite3")(":memory:");db.prepare("SELECT 1").get();db.close()',
      ],
      { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit" },
    );
    execFileSync(
      path.join(root, "AnyProjects"),
      [path.join(root, "resources/app/server/cli.js"), "--help"],
      { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit" },
    );
    const base = path.resolve("release", `AnyProjects-${version}-linux-${arch}`);
    run("tar", "-czf", base + ".tar.gz", "-C", tmp, "AnyProjects");
    if (appImage) {
      const runtime = process.env.APPIMAGE_RUNTIME;
      const args = [
        "--appimage-extract-and-run",
        ...(runtime ? ["--runtime-file", runtime] : []),
        root,
        base + ".AppImage",
      ];
      execFileSync("appimagetool", args, {
        env: { ...process.env, ARCH: arch === "arm64" ? "aarch64" : "x86_64" },
        stdio: "inherit",
      });
    }
    packageDeb(
      (file, ...args) =>
        execFileSync(file, args, { stdio: "inherit", env: { ...process.env, TMPDIR: tmp } }),
      tmp,
      root,
      arch,
      version,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) await main(linuxOptions(process.argv.slice(2)));
