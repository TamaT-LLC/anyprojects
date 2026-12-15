#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIN_SOURCE_DIMENSION = 1024;

const IOS_ICON_ENTRIES = [
  { idiom: "iphone", size: "20x20", scale: "2x", filename: "AppIcon-20x20@2x.png", px: 40 },
  { idiom: "iphone", size: "20x20", scale: "3x", filename: "AppIcon-20x20@3x.png", px: 60 },
  { idiom: "iphone", size: "29x29", scale: "2x", filename: "AppIcon-29x29@2x.png", px: 58 },
  { idiom: "iphone", size: "29x29", scale: "3x", filename: "AppIcon-29x29@3x.png", px: 87 },
  { idiom: "iphone", size: "40x40", scale: "2x", filename: "AppIcon-40x40@2x.png", px: 80 },
  { idiom: "iphone", size: "40x40", scale: "3x", filename: "AppIcon-40x40@3x.png", px: 120 },
  { idiom: "iphone", size: "60x60", scale: "2x", filename: "AppIcon-60x60@2x.png", px: 120 },
  { idiom: "iphone", size: "60x60", scale: "3x", filename: "AppIcon-60x60@3x.png", px: 180 },
  { idiom: "ipad", size: "20x20", scale: "1x", filename: "AppIcon-20x20@1x.png", px: 20 },
  { idiom: "ipad", size: "20x20", scale: "2x", filename: "AppIcon-20x20@2x-ipad.png", px: 40 },
  { idiom: "ipad", size: "29x29", scale: "1x", filename: "AppIcon-29x29@1x.png", px: 29 },
  { idiom: "ipad", size: "29x29", scale: "2x", filename: "AppIcon-29x29@2x-ipad.png", px: 58 },
  { idiom: "ipad", size: "40x40", scale: "1x", filename: "AppIcon-40x40@1x.png", px: 40 },
  { idiom: "ipad", size: "40x40", scale: "2x", filename: "AppIcon-40x40@2x-ipad.png", px: 80 },
  { idiom: "ipad", size: "76x76", scale: "1x", filename: "AppIcon-76x76@1x.png", px: 76 },
  { idiom: "ipad", size: "76x76", scale: "2x", filename: "AppIcon-76x76@2x.png", px: 152 },
  {
    idiom: "ipad",
    size: "83.5x83.5",
    scale: "2x",
    filename: "AppIcon-83.5x83.5@2x.png",
    px: 167,
  },
  {
    idiom: "ios-marketing",
    size: "1024x1024",
    scale: "1x",
    filename: "AppIcon-1024x1024@1x.png",
    px: 1024,
  },
];

const ANDROID_MIPMAP_DENSITIES = [
  { folder: "mipmap-mdpi", launcherPx: 48, foregroundPx: 108 },
  { folder: "mipmap-hdpi", launcherPx: 72, foregroundPx: 162 },
  { folder: "mipmap-xhdpi", launcherPx: 96, foregroundPx: 216 },
  { folder: "mipmap-xxhdpi", launcherPx: 144, foregroundPx: 324 },
  { folder: "mipmap-xxxhdpi", launcherPx: 192, foregroundPx: 432 },
];

function printHelp() {
  console.log(`Usage: node tools/generate-mobile-icons.mjs [options]

Generates deterministic iOS AppIcon.appiconset and Android mipmap-* launcher
icons from apps/web/public/anyprojects.png using sips on macOS.

Options:
  --check             Verify source PNG, deterministic Contents.json, and any
                      generated mobile icon outputs (cross-platform, CI-safe)
  --require-outputs   Fail under --check if target iOS/Android directories do not exist
  --dry-run           Validate source PNG and print planned outputs without writing
  --source <path>     Override source PNG path (default: apps/web/public/anyprojects.png)
  --mobile-dir <path> Override mobile app root (default: apps/mobile)
  --help, -h          Show this help message`);
}

function parseArgs(argv) {
  const options = {
    check: false,
    requireOutputs: false,
    dryRun: false,
    help: false,
    sourcePath: undefined,
    mobileDir: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--check") {
      options.check = true;
    } else if (arg === "--require-outputs") {
      options.requireOutputs = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--source") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("--source requires a path argument");
      }
      options.sourcePath = value;
      i += 1;
    } else if (arg === "--mobile-dir") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("--mobile-dir requires a path argument");
      }
      options.mobileDir = value;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
}

function readPngInfo(filePath) {
  const data = readFileSync(filePath);
  if (data.byteLength < 24 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`Invalid PNG signature: ${filePath}`);
  }
  const chunkType = data.subarray(12, 16).toString("ascii");
  if (chunkType !== "IHDR") {
    throw new Error(`Missing PNG IHDR header: ${filePath}`);
  }
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const sha256 = createHash("sha256").update(data).digest("hex");
  return { width, height, sha256, bytes: data.byteLength };
}

function buildIosContentsJson() {
  return `${JSON.stringify(
    {
      images: IOS_ICON_ENTRIES.map(({ idiom, size, scale, filename }) => ({
        filename,
        idiom,
        scale,
        size,
      })),
      info: {
        author: "xcode",
        version: 1,
      },
    },
    null,
    2,
  )}\n`;
}

function buildIconPlan(mobileDir) {
  const iosDir = path.join(mobileDir, "ios/App/App/Assets.xcassets/AppIcon.appiconset");
  const androidResDir = path.join(mobileDir, "android/app/src/main/res");

  const targets = [];
  for (const entry of IOS_ICON_ENTRIES) {
    targets.push({
      platform: "ios",
      path: path.join(iosDir, entry.filename),
      px: entry.px,
    });
  }
  for (const density of ANDROID_MIPMAP_DENSITIES) {
    const dir = path.join(androidResDir, density.folder);
    targets.push({
      platform: "android",
      path: path.join(dir, "ic_launcher.png"),
      px: density.launcherPx,
    });
    targets.push({
      platform: "android",
      path: path.join(dir, "ic_launcher_round.png"),
      px: density.launcherPx,
    });
    targets.push({
      platform: "android",
      path: path.join(dir, "ic_launcher_foreground.png"),
      px: density.foregroundPx,
    });
  }

  return {
    iosDir,
    contentsJsonPath: path.join(iosDir, "Contents.json"),
    contentsJsonText: buildIosContentsJson(),
    androidResDir,
    targets,
  };
}

function verifyExistingOutputs(plan, requireOutputs) {
  const iosExists = existsSync(plan.iosDir);
  const androidExists = existsSync(plan.androidResDir);

  if (!iosExists && !androidExists) {
    if (requireOutputs) {
      throw new Error(
        `Expected generated mobile icon directories do not exist (${plan.iosDir}, ${plan.androidResDir})`,
      );
    }
    return { checkedFiles: 0, skippedMissingDirs: true };
  }

  const errors = [];
  let checkedFiles = 0;

  if (iosExists || requireOutputs) {
    if (!existsSync(plan.contentsJsonPath)) {
      errors.push(`Missing iOS Contents.json: ${plan.contentsJsonPath}`);
    } else {
      const actualContents = readFileSync(plan.contentsJsonPath, "utf8");
      if (actualContents !== plan.contentsJsonText) {
        errors.push(`Out-of-date iOS Contents.json: ${plan.contentsJsonPath}`);
      } else {
        checkedFiles += 1;
      }
    }
  }

  for (const target of plan.targets) {
    const parentPresent = target.platform === "ios" ? iosExists : androidExists;
    if (!parentPresent && !requireOutputs) {
      continue;
    }
    if (!existsSync(target.path)) {
      errors.push(`Missing generated icon: ${target.path}`);
      continue;
    }
    const info = readPngInfo(target.path);
    if (info.width !== target.px || info.height !== target.px) {
      errors.push(
        `Unexpected icon dimensions for ${target.path}: got ${info.width}x${info.height}, expected ${target.px}x${target.px}`,
      );
      continue;
    }
    checkedFiles += 1;
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }

  return { checkedFiles, skippedMissingDirs: false };
}

function generateIconsWithSips(sourcePath, plan) {
  if (process.platform !== "darwin") {
    throw new Error(
      `Icon generation requires macOS 'sips' (current platform: ${process.platform}). Run with --check on Linux/CI.`,
    );
  }

  const sizeCache = new Map();
  mkdirSync(plan.iosDir, { recursive: true });
  writeFileSync(plan.contentsJsonPath, plan.contentsJsonText, "utf8");

  for (const target of plan.targets) {
    mkdirSync(path.dirname(target.path), { recursive: true });
    let bytes = sizeCache.get(target.px);
    if (bytes === undefined) {
      execFileSync("sips", ["-s", "format", "png", "-Z", String(target.px), sourcePath, "--out", target.path], {
        stdio: "pipe",
      });
      const generatedInfo = readPngInfo(target.path);
      if (generatedInfo.width !== target.px || generatedInfo.height !== target.px) {
        throw new Error(
          `sips produced ${generatedInfo.width}x${generatedInfo.height} for ${target.path}, expected ${target.px}x${target.px}`,
        );
      }
      bytes = readFileSync(target.path);
      sizeCache.set(target.px, bytes);
    } else {
      writeFileSync(target.path, bytes);
    }
  }

  return plan.targets.length + 1;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const repoRoot = path.resolve(import.meta.dirname, "..");
  const sourcePath = path.resolve(
    options.sourcePath ?? path.join(repoRoot, "apps/web/public/anyprojects.png"),
  );
  const mobileDir = path.resolve(options.mobileDir ?? path.join(repoRoot, "apps/mobile"));

  if (!existsSync(sourcePath)) {
    throw new Error(`Source icon not found: ${sourcePath}`);
  }
  const sourceInfo = readPngInfo(sourcePath);
  if (sourceInfo.width < MIN_SOURCE_DIMENSION || sourceInfo.height < MIN_SOURCE_DIMENSION) {
    throw new Error(
      `Source icon must be at least ${MIN_SOURCE_DIMENSION}x${MIN_SOURCE_DIMENSION}, got ${sourceInfo.width}x${sourceInfo.height}`,
    );
  }
  if (sourceInfo.width !== sourceInfo.height) {
    throw new Error(
      `Source icon must be square, got ${sourceInfo.width}x${sourceInfo.height}`,
    );
  }

  const plan = buildIconPlan(mobileDir);

  if (options.dryRun) {
    console.log(
      `Source OK: ${sourcePath} (${sourceInfo.width}x${sourceInfo.height}, sha256=${sourceInfo.sha256.slice(0, 12)})`,
    );
    console.log(`Planned outputs (${plan.targets.length + 1} files) under ${mobileDir}:`);
    console.log(`  ${path.relative(repoRoot, plan.contentsJsonPath)}`);
    for (const target of plan.targets) {
      console.log(`  ${path.relative(repoRoot, target.path)} (${target.px}x${target.px})`);
    }
    return;
  }

  if (options.check) {
    const result = verifyExistingOutputs(plan, options.requireOutputs);
    if (result.skippedMissingDirs) {
      console.log(
        `Source OK (${sourceInfo.width}x${sourceInfo.height}, sha256=${sourceInfo.sha256.slice(0, 12)}); mobile output directories not present yet, skipping output verification.`,
      );
    } else {
      console.log(
        `Verified source PNG and ${result.checkedFiles} generated mobile icon artifacts.`,
      );
    }
    return;
  }

  const writtenCount = generateIconsWithSips(sourcePath, plan);
  console.log(`Generated ${writtenCount} mobile icon artifacts under ${mobileDir}.`);
}

main();
