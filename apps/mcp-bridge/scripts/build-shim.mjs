import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(scriptDir, "..");
const srcPath = path.join(pkgRoot, "native", "process-shim.c");
const outDir = path.join(pkgRoot, "native-bin");
const outPath = path.join(outDir, "process-shim");
const tmpOutPath = path.join(outDir, `.process-shim.${process.pid}.tmp`);

mkdirSync(outDir, { recursive: true });

const compiler = process.env.CC || (process.platform === "darwin" ? "clang" : "cc");
const args = ["-O2", "-Wall", "-Wextra", "-o", tmpOutPath, srcPath];

try {
  execFileSync(compiler, args, { stdio: "inherit" });
  chmodSync(tmpOutPath, 0o755);
  renameSync(tmpOutPath, outPath);
  console.log(`Built process-shim -> ${outPath}`);
} catch (error) {
  try {
    unlinkSync(tmpOutPath);
  } catch {
    // ignore cleanup errors
  }
  throw error;
}
