import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  ".turbo",
  "coverage",
  ".phase0-results",
  "dist",
  "build",
  "release",
]);

const SKIP_REL_PREFIXES = [
  "apps/mcp-bridge/native-bin",
  "apps/mobile/ios",
  "apps/mobile/android",
  "tools/statechart",
  "verification",
];

const WORKSPACE_TEST_DIR_RE = /^(apps|packages|services)\/[^/]+\/test$/;
const TEST_FILE_RE = /\.test\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SKIP_FILE_NAMES = new Set([".DS_Store"]);
const SKIP_FILE_EXT_RE = /\.(db|db-shm|db-wal|sock|tsbuildinfo)$/;

function shouldSkipPath(relPath, isDirectory) {
  if (SKIP_REL_PREFIXES.some((prefix) => relPath === prefix || relPath.startsWith(`${prefix}/`))) {
    return true;
  }
  if (isDirectory) {
    return WORKSPACE_TEST_DIR_RE.test(relPath);
  }
  const baseName = relPath.includes("/") ? relPath.slice(relPath.lastIndexOf("/") + 1) : relPath;
  if (SKIP_FILE_NAMES.has(baseName)) {
    return true;
  }
  if (TEST_FILE_RE.test(baseName) || SKIP_FILE_EXT_RE.test(baseName)) {
    return true;
  }
  return false;
}

function copyFilteredWorkspace(srcDir, dstDir, relBase = "") {
  mkdirSync(dstDir, { recursive: true });
  const entries = readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name) || shouldSkipPath(relPath, true)) {
        continue;
      }
      copyFilteredWorkspace(join(srcDir, entry.name), join(dstDir, entry.name), relPath);
      continue;
    }
    if (entry.isFile()) {
      if (shouldSkipPath(relPath, false)) {
        continue;
      }
      const targetPath = join(dstDir, entry.name);
      mkdirSync(dirname(targetPath), { recursive: true });
      copyFileSync(join(srcDir, entry.name), targetPath);
    }
  }
}

const repoRoot = resolve(process.cwd());
const tempRoot = mkdtempSync(join(tmpdir(), "anyprojects-depgraph-"));
const stagedRepoDir = join(tempRoot, "repo");
const storePath = join(tempRoot, "store.sqlite");

try {
  copyFilteredWorkspace(repoRoot, stagedRepoDir);
  const extraArgs = process.argv.slice(2);
  const hasExplicitStore = extraArgs.some((arg) => arg === "--store" || arg.startsWith("--store="));
  const scanArgs = [
    "dlx",
    "@tamat-llc/depgraph@latest",
    "scan",
    ...(hasExplicitStore ? [] : ["--store", storePath]),
    ...extraArgs,
  ];
  const result = spawnSync("pnpm", scanArgs, {
    cwd: stagedRepoDir,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) {
    throw result.error;
  }
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
