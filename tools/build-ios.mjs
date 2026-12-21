import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "sync-only": { type: "boolean" },
    simulator: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log(`Usage: node tools/build-ios.mjs [--sync-only | --simulator]
  Build mobile assets and sync Capacitor with CocoaPods.
  Default: compile unsigned for generic iOS with Xcode.
  --sync-only  Stop after sync
  --simulator  Compile unsigned for generic iOS Simulator`);
  process.exit(0);
}
if (values.simulator && values["sync-only"]) throw new Error("Choose one iOS build mode.");
const cwd = resolve(import.meta.dirname, "..");
function run(command, args) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}
const mobile = ["--filter", "@anyprojects/mobile"];
run("pod", ["--version"]);
run("pnpm", [...mobile, "build"]);

// Command Line Tools にも xcodebuild のスタブがあり、Capacitor の最終 clean が失敗する。
let hasXcode = true;
try {
  execFileSync("xcodebuild", ["-version"], { stdio: "ignore" });
} catch {
  hasXcode = false;
}
if (!hasXcode && values["sync-only"]) {
  console.warn("Xcode unavailable. Copying assets and installing checked-in pods without Xcode clean. Run cap sync ios on Xcode after plugin changes.");
  run("pnpm", [...mobile, "exec", "cap", "copy", "ios"]);
  run("pod", ["install", "--project-directory=apps/mobile/ios/App"]);
} else {
  run("pnpm", [...mobile, "sync:ios"]);
}
if (!values["sync-only"]) {
  const derived = mkdtempSync(join(tmpdir(), "anyprojects-ios-"));
  try {
    run("xcodebuild", [
      "-workspace", "apps/mobile/ios/App/App.xcworkspace", "-scheme", "App",
      "-configuration", "Release", "-derivedDataPath", derived,
      "-destination", values.simulator ? "generic/platform=iOS Simulator" : "generic/platform=iOS",
      "CODE_SIGNING_ALLOWED=NO", "CODE_SIGNING_REQUIRED=NO", "build",
    ]);
  } finally {
    rmSync(derived, { recursive: true, force: true });
  }
}
