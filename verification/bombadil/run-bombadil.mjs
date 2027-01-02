import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_FIXTURE, startHarnessServer } from "./harness-server.mjs";
import { responsiveArgs } from "./responsive-args.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const specPath = path.join(__dirname, "web.spec.ts");

function resolveBombadilCommand() {
  const platformKey = `${os.platform()}-${os.arch()}`;
  const nativeBinaryMap = {
    "darwin-arm64": "bombadil-darwin-arm64",
    "linux-arm64": "bombadil-linux-arm64",
    "linux-x64": "bombadil-linux-x64",
  };
  const nativeBinary = nativeBinaryMap[platformKey];
  if (nativeBinary) {
    const candidate = path.join(
      repoRoot,
      "node_modules",
      "@antithesishq",
      "bombadil",
      "binaries",
      nativeBinary,
    );
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const binShim = path.join(repoRoot, "node_modules", ".bin", "bombadil");
  if (fs.existsSync(binShim)) {
    return binShim;
  }
  return "bombadil";
}

function killProcessGroup(pid, signal) {
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, signal);
    } else {
      process.kill(pid, signal);
    }
    return true;
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ESRCH") {
      return false;
    }
    throw err;
  }
}

function buildWebIntoTempDir(tmpDistDir, wsUrl) {
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const result = spawnSync(
    pnpmCmd,
    [
      "--filter",
      "@anyprojects/web",
      "exec",
      "vite",
      "build",
      "--outDir",
      tmpDistDir,
      "--emptyOutDir",
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        VITE_WS_URL: wsUrl,
      },
      stdio: "inherit",
    },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`vite build failed with exit code ${result.status ?? 1}`);
  }
}

async function runDoctorChecks(origin, distDir) {
  const healthRes = await fetch(new URL("/__harness/health", origin));
  if (healthRes.status !== 200) {
    throw new Error(`Doctor check failed: /__harness/health returned HTTP ${healthRes.status}`);
  }
  const healthBody = await healthRes.json();
  if (healthBody?.ok !== true) {
    throw new Error("Doctor check failed: /__harness/health payload ok !== true");
  }

  const rootRes = await fetch(new URL("/", origin));
  if (rootRes.status !== 200) {
    throw new Error(`Doctor check failed: / returned HTTP ${rootRes.status}`);
  }
  const rootHtml = await rootRes.text();
  if (!rootHtml.includes('<div id="root">')) {
    throw new Error("Doctor check failed: / did not serve expected SPA index.html");
  }

  // An HTTP server hides root-relative asset errors that leave the desktop window blank.
  const renderer = pathToFileURL(path.join(distDir, "index.html"));
  const bundle = new URL(".", renderer).href;
  const assets = rootHtml.matchAll(/<(?:script|link)\b[^>]*\s(?:src|href)=["']([^"']+)["']/gi);
  for (const [, src] of assets) {
    const url = new URL(src, renderer);
    if (url.protocol === "file:" && (!url.href.startsWith(bundle) || !fs.existsSync(url))) {
      throw new Error(
        `Doctor check failed: desktop renderer cannot resolve ${src} from index.html`,
      );
    }
  }

  const missingAssetRes = await fetch(new URL("/assets/__doctor_missing_asset__.js", origin));
  if (missingAssetRes.status !== 404) {
    throw new Error(
      `Doctor check failed: missing /assets/* returned HTTP ${missingAssetRes.status} (expected 404)`,
    );
  }
}

function buildBombadilArgs(origin, rawArgs, spec = specPath) {
  let headed = false;
  let hasTimeLimit = false;
  let hasReproduce = false;
  let hasWidth = false;
  let hasHeight = false;
  let hasNoSandbox = false;
  let hasHeadless = false;
  const forwarded = [];

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === "--") {
      continue;
    }
    if (arg === "--headed") {
      headed = true;
      continue;
    }
    if (arg === "--headless") {
      hasHeadless = true;
    } else if (arg === "--time-limit" || arg.startsWith("--time-limit=")) {
      hasTimeLimit = true;
    } else if (arg === "--reproduce" || arg.startsWith("--reproduce=")) {
      hasReproduce = true;
    } else if (arg === "--width" || arg.startsWith("--width=")) {
      hasWidth = true;
    } else if (arg === "--height" || arg.startsWith("--height=")) {
      hasHeight = true;
    } else if (arg === "--no-sandbox") {
      hasNoSandbox = true;
    }
    forwarded.push(arg);
  }

  const args = ["browser", "test"];
  if (!hasReproduce) {
    args.push("--exit-on-violation");
  }
  if (!headed && !hasHeadless) {
    args.push("--headless");
  }
  if (!hasWidth) {
    args.push("--width", "1280");
  }
  if (!hasHeight) {
    args.push("--height", "800");
  }
  if (process.platform === "linux" && process.env.CI && !hasNoSandbox) {
    args.push("--no-sandbox");
  }
  if (!hasTimeLimit && !hasReproduce) {
    args.push("--time-limit", "30s");
  }

  args.push(...forwarded, origin, spec);
  return args;
}

const tmpDistDir = fs.mkdtempSync(path.join(os.tmpdir(), "anyprojects-bombadil-dist-"));

let harness = null;
let bombadilChild = null;
let cleanupPromise = null;

function cleanup(reason) {
  cleanupPromise ??= (async () => {
    if (
      bombadilChild?.pid &&
      bombadilChild.exitCode === null &&
      bombadilChild.signalCode === null
    ) {
      const pid = bombadilChild.pid;
      const aliveAfterTerm = killProcessGroup(pid, "SIGTERM");
      if (aliveAfterTerm) {
        await new Promise((resolve) => {
          const onExit = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            bombadilChild.off("close", onExit);
            try {
              killProcessGroup(pid, "SIGKILL");
            } catch {
              // ignore errors during forced shutdown
            }
            resolve();
          }, 1_500);
          timer.unref();
          bombadilChild.once("close", onExit);
        });
      }
    }

    if (harness) {
      const counters = await harness.close();
      console.log(`[bombadil-harness] shutdown (${reason}) counters:`, JSON.stringify(counters));
    }

    try {
      fs.rmSync(tmpDistDir, { recursive: true, force: true });
    } catch (err) {
      console.error("[bombadil-harness] failed to remove temp dist dir:", err);
    }
  })();

  return cleanupPromise;
}

const SIGNAL_EXIT_CODES = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129,
};

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    void cleanup(signal).finally(() => {
      process.exit(SIGNAL_EXIT_CODES[signal] ?? 1);
    });
  });
}

async function main() {
  harness = await startHarnessServer({
    distDir: tmpDistDir,
    host: "127.0.0.1",
    port: 0,
  });

  const wsOrigin = `${harness.origin.replace(/^http:\/\//, "ws://")}/ws`;
  console.log(
    `[bombadil-harness] started single-origin server at ${harness.origin} (ws: ${wsOrigin})`,
  );

  console.log(`[bombadil-harness] building apps/web into ${tmpDistDir}`);
  buildWebIntoTempDir(tmpDistDir, wsOrigin);

  await runDoctorChecks(harness.origin, tmpDistDir);
  console.log("[bombadil-harness] doctor health checks passed");

  const bombadilCmd = resolveBombadilCommand();
  const raw = process.argv.slice(2);
  const single = raw.some((arg) => /^--(width|height|reproduce|headed)(=|$)/.test(arg));
  const responsive = path.join(__dirname, "shell-responsive.spec.ts");
  const full = buildBombadilArgs(
    `${harness.origin}/?lang=en`,
    raw,
    raw.some((arg) => /^--(width|height)(=|$)/.test(arg)) ? responsive : specPath,
  );
  const result = await runPass(bombadilCmd, full);
  if (result || single) return result;

  for (const [width, height, lang] of [
    [1280, 800, "ja"],
    [800, 800, "en"],
    [800, 800, "ja"],
    [390, 844, "en"],
    [390, 844, "ja"],
  ]) {
    harness.resetFixtures();
    const args = responsiveArgs(raw, width, height, lang);
    const pass = buildBombadilArgs(`${harness.origin}/?lang=${lang}`, args, responsive);
    const code = await runPass(bombadilCmd, pass);
    if (code) return code;
  }
  // 同じ 6 条件で supervisor の初期表示を別の認証済み接続から検査する。
  const supervisor = path.join(__dirname, "group-supervisor.spec.ts");
  for (const [width, height] of [
    [1280, 800],
    [800, 800],
    [390, 844],
  ]) {
    for (const lang of ["en", "ja"]) {
      harness.resetFixtures();
      const args = responsiveArgs(raw, width, height, `${lang}-supervisor`);
      const url = `${harness.origin}/?lang=${lang}&token=${DEFAULT_FIXTURE.seedSupervisorToken}`;
      const code = await runPass(bombadilCmd, buildBombadilArgs(url, args, supervisor));
      if (code) return code;
      if (harness.getCounters().supervisor_group_requests)
        throw Error("supervisor がグループの詳細または予約操作を要求しました");
    }
  }
  return 0;
}

async function runPass(bombadilCmd, bombadilArgs) {
  console.log(
    `[bombadil-harness] running: ${path.basename(bombadilCmd)} ${bombadilArgs.join(" ")}`,
  );

  const exitCode = await new Promise((resolve, reject) => {
    bombadilChild = spawn(bombadilCmd, bombadilArgs, {
      cwd: repoRoot,
      detached: process.platform !== "win32",
      env: process.env,
      stdio: "inherit",
    });

    bombadilChild.once("error", reject);
    bombadilChild.once("close", (code, signal) => {
      if (code !== null) {
        resolve(code);
      } else if (signal) {
        resolve(SIGNAL_EXIT_CODES[signal] ?? 1);
      } else {
        resolve(1);
      }
    });
  });

  return exitCode;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (err) {
  console.error("[bombadil-harness] fatal error:", err);
  exitCode = 1;
} finally {
  await cleanup("exit");
}

process.exit(exitCode);
