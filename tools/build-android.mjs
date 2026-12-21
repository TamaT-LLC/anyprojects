#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const mobileDir = path.join(repoRoot, "apps/mobile");
const androidDir = path.join(mobileDir, "android");

const MIN_JDK_MAJOR = 21;
const MAX_JDK_MAJOR = 24;

function printHelp() {
  console.log(`Usage: node tools/build-android.mjs [options]

Builds the @anyprojects/mobile web bundle, syncs Capacitor Android plugins/assets,
and compiles an Android APK (or AAB) via Gradle.

Options:
  --release                        Build release APK (:app:assembleRelease)
  --bundle                         Build Android App Bundle (:app:bundleRelease)
  --allow-missing-google-services  Allow --release/--bundle without app/google-services.json (disables FCM push)
  --sync-only                      Run web build + cap sync android without invoking Gradle
  --skip-web-build                 Skip Vite web bundle build (still runs cap sync android)
  --no-daemon                      Pass --no-daemon to Gradle
  --help, -h                       Show this help message`);
}

function parseArgs(argv) {
  const options = {
    release: false,
    bundle: false,
    allowMissingGoogleServices: false,
    syncOnly: false,
    skipWebBuild: false,
    noDaemon: process.env.CI === "true",
    help: false,
  };

  for (const arg of argv) {
    if (arg === "--") {
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--release") {
      options.release = true;
    } else if (arg === "--bundle") {
      options.bundle = true;
    } else if (arg === "--allow-missing-google-services") {
      options.allowMissingGoogleServices = true;
    } else if (arg === "--sync-only") {
      options.syncOnly = true;
    } else if (arg === "--skip-web-build") {
      options.skipWebBuild = true;
    } else if (arg === "--no-daemon") {
      options.noDaemon = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (options.release && options.bundle) {
    throw new Error("Specify either --release or --bundle, not both.");
  }

  return options;
}

function getJavaMajorVersion(javaBin) {
  const result = spawnSync(javaBin, ["-version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const match = /version\s+"(\d+)/.exec(combined);
  return match ? Number.parseInt(match[1], 10) : null;
}

function inspectJavaHome(candidate) {
  if (!candidate) {
    return null;
  }
  const javaBin = path.join(candidate, "bin", process.platform === "win32" ? "java.exe" : "java");
  if (!existsSync(javaBin)) {
    return null;
  }
  const major = getJavaMajorVersion(javaBin);
  return major === null ? null : { home: candidate, major };
}

function isSupportedJavaMajor(major) {
  return major >= MIN_JDK_MAJOR && major <= MAX_JDK_MAJOR;
}

function resolveJavaHome() {
  if (process.env.JAVA_HOME) {
    const inspected = inspectJavaHome(process.env.JAVA_HOME);
    if (inspected && isSupportedJavaMajor(inspected.major)) {
      return inspected;
    }
    if (inspected) {
      throw new Error(
        `JAVA_HOME is set to "${process.env.JAVA_HOME}" (JDK ${inspected.major}), but Gradle 8.14.3 requires JDK ${MIN_JDK_MAJOR}-${MAX_JDK_MAJOR}.`,
      );
    }
    throw new Error(
      `JAVA_HOME is set to "${process.env.JAVA_HOME}", but JDK ${MIN_JDK_MAJOR}-${MAX_JDK_MAJOR} was not found there.`,
    );
  }

  const candidates = [];
  if (process.platform === "darwin") {
    candidates.push(
      "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home",
      "/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home",
      "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
      path.join(homedir(), "Applications/Android Studio.app/Contents/jbr/Contents/Home"),
    );
    for (const versionSpec of ["21", "21+"]) {
      try {
        const macHome = execFileSync("/usr/libexec/java_home", ["-v", versionSpec], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (macHome) {
          candidates.push(macHome);
        }
      } catch {
        // Ignore if /usr/libexec/java_home cannot locate a matching registered JDK.
      }
    }
  } else if (process.platform === "linux") {
    candidates.push(
      "/usr/lib/jvm/java-21-openjdk-amd64",
      "/usr/lib/jvm/java-21-openjdk-arm64",
      "/usr/lib/jvm/temurin-21-jdk-amd64",
      "/usr/lib/jvm/temurin-21-jdk-arm64",
    );
  }

  for (const candidate of candidates) {
    const inspected = inspectJavaHome(candidate);
    if (inspected && isSupportedJavaMajor(inspected.major)) {
      return inspected;
    }
  }

  throw new Error(
    `JDK ${MIN_JDK_MAJOR}-${MAX_JDK_MAJOR} not found. Set JAVA_HOME to a JDK 21 installation (e.g. \`brew install openjdk@21\`).`,
  );
}

function readLocalPropertiesSdkDir() {
  const localPropsPath = path.join(androidDir, "local.properties");
  if (!existsSync(localPropsPath)) {
    return null;
  }
  const content = readFileSync(localPropsPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("sdk.dir=")) {
      const rawValue = line.slice("sdk.dir=".length).trim();
      if (rawValue) {
        return rawValue.replaceAll("\\:", ":").replaceAll("\\\\", "\\");
      }
    }
  }
  return null;
}

function resolveAndroidSdk() {
  // Match Android Gradle Plugin precedence: local.properties sdk.dir takes precedence over env vars.
  const candidates = [
    readLocalPropertiesSdkDir(),
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(homedir(), "Library/Android/sdk"),
    path.join(homedir(), "Android/Sdk"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "Android SDK not found. Set ANDROID_HOME or install the Android SDK (e.g. ~/Library/Android/sdk).",
  );
}

function readCompileSdkVersion() {
  const varsPath = path.join(androidDir, "variables.gradle");
  if (!existsSync(varsPath)) {
    return null;
  }
  const content = readFileSync(varsPath, "utf8");
  const match = /compileSdkVersion\s*=\s*(\d+)/.exec(content);
  return match ? Number.parseInt(match[1], 10) : null;
}

function runCommand(cmd, args, cwd, env) {
  execFileSync(cmd, args, {
    cwd,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

function formatSizeMb(filePath) {
  const bytes = statSync(filePath).size;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  if (!existsSync(path.join(androidDir, "settings.gradle"))) {
    throw new Error(
      `Android Gradle project not found at ${androidDir}. Run \`pnpm --filter @anyprojects/mobile exec cap add android\` first.`,
    );
  }

  const isWin = process.platform === "win32";
  const pnpmCmd = isWin ? "pnpm.cmd" : "pnpm";
  let execEnv = { ...process.env };

  if (!options.syncOnly) {
    const googleServicesPath = path.join(androidDir, "app/google-services.json");
    const googleServicesExists = existsSync(googleServicesPath);
    if (googleServicesExists && readFileSync(googleServicesPath, "utf8").trim().length === 0) {
      throw new Error(
        `${googleServicesPath} is empty. Provide a valid Firebase config or remove the empty file.`,
      );
    }
    if (!googleServicesExists) {
      if ((options.release || options.bundle) && !options.allowMissingGoogleServices) {
        throw new Error(
          `Missing ${googleServicesPath} for release build. Add Firebase google-services.json or pass --allow-missing-google-services to build with FCM push notifications disabled.`,
        );
      }
      console.warn(
        "[build-android] Notice: apps/mobile/android/app/google-services.json not found; FCM push notifications will be disabled safely at runtime.",
      );
    }

    const java = resolveJavaHome();
    const androidSdk = resolveAndroidSdk();
    const compileSdk = readCompileSdkVersion();

    if (compileSdk !== null) {
      const platformDir = path.join(androidSdk, "platforms", `android-${compileSdk}`);
      if (!existsSync(platformDir)) {
        throw new Error(
          `Android SDK Platform ${compileSdk} is missing at ${platformDir}. Install it with: android sdk install platforms/android-${compileSdk} build-tools/${compileSdk}.0.0`,
        );
      }
    }

    const pathSep = isWin ? ";" : ":";
    execEnv = {
      ...process.env,
      JAVA_HOME: java.home,
      ANDROID_HOME: androidSdk,
      ANDROID_SDK_ROOT: androidSdk,
      PATH: `${path.join(java.home, "bin")}${pathSep}${process.env.PATH ?? ""}`,
    };

    console.log(`[build-android] JDK ${java.major}: ${java.home}`);
    console.log(`[build-android] Android SDK: ${androidSdk}`);
  }

  if (!options.skipWebBuild) {
    console.log("[build-android] Building @anyprojects/mobile web bundle...");
    runCommand(pnpmCmd, ["--filter", "@anyprojects/mobile", "run", "build"], repoRoot, execEnv);
  }

  console.log("[build-android] Syncing Capacitor Android project...");
  runCommand(
    pnpmCmd,
    ["--filter", "@anyprojects/mobile", "exec", "cap", "sync", "android"],
    repoRoot,
    execEnv,
  );

  if (options.syncOnly) {
    console.log("[build-android] Sync complete.");
    return;
  }

  const gradleTask = options.bundle
    ? ":app:bundleRelease"
    : options.release
      ? ":app:assembleRelease"
      : ":app:assembleDebug";
  const gradleArgs = [
    gradleTask,
    ...(options.allowMissingGoogleServices ? ["-PanyprojectsAllowMissingGoogleServices=true"] : []),
    ...(options.noDaemon ? ["--no-daemon"] : []),
  ];
  const gradlew = isWin ? ".\\gradlew.bat" : "./gradlew";

  console.log(`[build-android] Running Gradle task ${gradleTask}...`);
  runCommand(gradlew, gradleArgs, androidDir, execEnv);

  const signed = ["ANDROID_KEYSTORE_PATH", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS", "ANDROID_KEY_PASSWORD"].every((key) => execEnv[key]?.trim());
  const outputPath = options.bundle
    ? path.join(androidDir, "app/build/outputs/bundle/release/app-release.aab")
    : options.release
      ? path.join(androidDir, `app/build/outputs/apk/release/app-release${signed ? "" : "-unsigned"}.apk`)
      : path.join(androidDir, "app/build/outputs/apk/debug/app-debug.apk");

  if (existsSync(outputPath)) {
    console.log(`[build-android] Output ready: ${outputPath} (${formatSizeMb(outputPath)})`);
  } else {
    console.log(`[build-android] Build succeeded (task: ${gradleTask}).`);
  }
}

try {
  main();
} catch (err) {
  console.error(`[build-android] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
