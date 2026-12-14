import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { packager } from "@electron/packager";
import { build } from "esbuild";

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
  copy("apps/web/dist", "web");
  copy("apps/mcp-bridge/native-bin/process-shim", "native-bin/process-shim");
  for (const file of ["package.json", "LICENSE", "lib", "prebuilds/darwin-arm64.node"]) {
    copy("node_modules/electron-sqlite/" + file, "node_modules/better-sqlite3/" + file);
  }
  const { version } = JSON.parse(readFileSync("apps/desktop/package.json", "utf8"));
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "anyprojects", version, type: "module", main: "desktop/main.js" }),
  );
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
    electronVersion: "44.10.2",
    platform: "darwin",
    arch: "arm64",
    asar: false,
    prune: false,
    icon,
    out: "release",
    overwrite: true,
  });
  const app = path.join(output, "AnyProjects.app");
  run("codesign", "--force", "--deep", "--sign", "-", app);
  run("codesign", "--verify", "--deep", "--strict", app);
  console.log(app);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
