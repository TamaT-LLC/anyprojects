import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(scriptDir, "..");
const win = process.platform === "win32";
const srcPath = path.join(pkgRoot, "native", win ? "process-shim-win.c" : "process-shim.c");
const outDir = path.join(pkgRoot, "native-bin");
const outPath = path.join(outDir, win ? "process-shim.exe" : "process-shim");
const tmpOutPath = path.join(outDir, `.process-shim.${process.pid}.tmp${win ? ".exe" : ""}`);

mkdirSync(outDir, { recursive: true });

function buildWindows() {
  const failures = [];
  const objectPath = `${tmpOutPath}.obj`;
  const llvmClang = path.join(
    process.env.ProgramFiles ?? "C:\\Program Files",
    "LLVM",
    "bin",
    "clang.exe",
  );
  for (const compiler of new Set([process.env.CC, "clang", llvmClang, "cl", "clang-cl", "gcc"])) {
    if (!compiler) continue;
    const msvc = /^(?:clang-)?cl(?:\.exe)?$/i.test(path.basename(compiler));
    const args = msvc
      ? ["/nologo", "/O2", "/W4", "/utf-8", `/Fo${objectPath}`, `/Fe${tmpOutPath}`, srcPath]
      : [
          "-O2",
          "-Wall",
          "-Wextra",
          ...(/gcc/i.test(path.basename(compiler)) ? ["-municode"] : []),
          "-o",
          tmpOutPath,
          srcPath,
        ];
    try {
      execFileSync(compiler, args, { windowsHide: true, stdio: "inherit" });
      return;
    } catch (error) {
      failures.push(error);
    } finally {
      if (msvc) rmSync(objectPath, { force: true });
    }
  }
  throw new AggregateError(failures, "Win32 process-shim のコンパイルに失敗しました");
}

try {
  if (win) buildWindows();
  else {
    const compiler = process.env.CC || (process.platform === "darwin" ? "clang" : "cc");
    execFileSync(compiler, ["-O2", "-Wall", "-Wextra", "-o", tmpOutPath, srcPath], {
      stdio: "inherit",
    });
    chmodSync(tmpOutPath, 0o755);
    if (process.platform === "darwin") {
      const peer = path.join(outDir, "peer-pid");
      const tmp = path.join(outDir, `.peer-pid.${process.pid}.tmp`);
      try {
        execFileSync(
          compiler,
          ["-O2", "-Wall", "-Wextra", "-o", tmp, path.join(pkgRoot, "native", "peer-pid.c")],
          {
            stdio: "inherit",
          },
        );
        chmodSync(tmp, 0o755);
        renameSync(tmp, peer);
        console.log(`Built peer-pid -> ${peer}`);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
  }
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
