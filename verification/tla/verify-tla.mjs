#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const STATECHART_BIN = path.join(REPO_ROOT, "tools", "statechart", "statechart");

const EXPECTED_OUT_FILES = ["chart.mmd", "report.md"];

const MODELS = [
  {
    name: "group-stage3-baton",
    spec: "GroupStage3Baton.tla",
    config: "GroupStage3Baton.cfg",
    view: "GroupStage3Baton.view.mjs",
  },
  {
    name: "group-project-intake",
    spec: "GroupProjectIntake.tla",
    config: "GroupProjectIntake.cfg",
    view: "GroupProjectIntake.view.mjs",
  },
  {
    name: "space-subscription-and-lock-sync",
    spec: "SpaceSubscriptionAndLockSync.tla",
    config: "SpaceSubscriptionAndLockSync.cfg",
    view: "SpaceSubscriptionAndLockSync.view.mjs",
  },
  {
    name: "privileged-command-lifecycle",
    spec: "PrivilegedCommandLifecycle.tla",
    config: "PrivilegedCommandLifecycle.cfg",
    view: "PrivilegedCommandLifecycle.view.mjs",
  },
  {
    name: "chat-membership",
    spec: "ChatMembership.tla",
    config: "ChatMembership.cfg",
    view: "ChatMembership.view.mjs",
  },
  {
    name: "project-repositories",
    spec: "ProjectRepositories.tla",
    config: "ProjectRepositories.cfg",
    view: "ProjectRepositories.view.mjs",
  },
  {
    name: "turn-outbox-recovery",
    spec: "TurnOutboxRecovery.tla",
    config: "TurnOutboxRecovery.cfg",
    view: "TurnOutboxRecovery.view.mjs",
  },
  {
    name: "ws-zero-flicker-sync",
    spec: "WsZeroFlickerSync.tla",
    config: "WsZeroFlickerSync.cfg",
    view: "WsZeroFlickerSync.view.mjs",
  },
  {
    name: "coordinator-inbox-scheduler",
    spec: "CoordinatorInboxScheduler.tla",
    config: "CoordinatorInboxScheduler.cfg",
    view: "CoordinatorInboxScheduler.view.mjs",
  },
  {
    name: "verification-adopt-gate",
    spec: "VerificationAdoptGate.tla",
    config: "VerificationAdoptGate.cfg",
    view: "VerificationAdoptGate.view.mjs",
  },
  {
    name: "execution-plan-barrier",
    spec: "ExecutionPlanBarrier.tla",
    config: "ExecutionPlanBarrier.cfg",
    view: "ExecutionPlanBarrier.view.mjs",
  },
  {
    name: "media-cas-lifecycle",
    spec: "MediaCasLifecycle.tla",
    config: "MediaCasLifecycle.cfg",
    view: "MediaCasLifecycle.view.mjs",
  },
];

function parseCliMode(argv) {
  let checkFlag = false;
  let writeFlag = false;

  for (const arg of argv) {
    if (arg === "--check") {
      checkFlag = true;
    } else if (arg === "--write") {
      writeFlag = true;
    } else {
      return {
        ok: false,
        error: `Unknown argument: ${arg}`,
      };
    }
  }

  if (checkFlag && writeFlag) {
    return {
      ok: false,
      error: "Cannot specify both --check and --write.",
    };
  }

  return {
    ok: true,
    mode: writeFlag ? "write" : "check",
  };
}

function buildMiseEnv(miseDataDir) {
  if (!miseDataDir) {
    return {};
  }
  return {
    MISE_DATA_DIR: miseDataDir,
    MISE_CACHE_DIR: path.join(miseDataDir, "cache"),
    MISE_STATE_DIR: path.join(miseDataDir, "state"),
  };
}

function buildChildEnv() {
  const nodeDir = path.dirname(process.execPath);
  const currentPath = process.env.PATH ?? "";
  const nextPath = currentPath ? `${nodeDir}${path.delimiter}${currentPath}` : nodeDir;
  const miseDataDir = process.env.STATECHART_MISE_DATA_DIR;

  return {
    ...process.env,
    ...buildMiseEnv(miseDataDir),
    PATH: nextPath,
  };
}

function runStatechart(model, tmpModelOut, childEnv) {
  const modelDir = path.join(__dirname, model.name);
  const specPath = path.join(modelDir, model.spec);
  const configPath = path.join(modelDir, model.config);
  const viewPath = path.join(modelDir, model.view);

  const result = spawnSync(
    STATECHART_BIN,
    [specPath, "--config", configPath, "--view", viewPath, "--out", tmpModelOut],
    {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: "inherit",
    },
  );

  if (result.error) {
    console.error(`[ERROR] Failed to spawn statechart for ${model.name}: ${result.error.message}`);
    return 2;
  }

  if (result.signal) {
    console.error(`[ERROR] statechart terminated by signal ${result.signal} for ${model.name}`);
    return 2;
  }

  return result.status ?? 2;
}

function verifyGeneratedArtifacts(modelName, tmpModelOut) {
  for (const fileName of EXPECTED_OUT_FILES) {
    const filePath = path.join(tmpModelOut, fileName);
    if (!fs.existsSync(filePath)) {
      console.error(`[ERROR] Missing generated artifact ${fileName} for ${modelName}.`);
      return false;
    }
  }
  return true;
}

function syncCommittedOut(modelName, tmpModelOut, committedOutDir) {
  fs.mkdirSync(committedOutDir, { recursive: true });

  const existingEntries = fs.readdirSync(committedOutDir);
  for (const entry of existingEntries) {
    if (!EXPECTED_OUT_FILES.includes(entry)) {
      fs.rmSync(path.join(committedOutDir, entry), { recursive: true, force: true });
    }
  }

  for (const fileName of EXPECTED_OUT_FILES) {
    const src = path.join(tmpModelOut, fileName);
    const dst = path.join(committedOutDir, fileName);
    fs.copyFileSync(src, dst);
  }

  console.log(
    `[WRITE] Updated verification/tla/${modelName}/out/{${EXPECTED_OUT_FILES.join(",")}}`,
  );
}

function checkCommittedOut(modelName, tmpModelOut, committedOutDir) {
  const driftMessages = [];

  if (!fs.existsSync(committedOutDir) || !fs.statSync(committedOutDir).isDirectory()) {
    driftMessages.push(
      `[DRIFT] verification/tla/${modelName}/out/ does not exist. Run: pnpm verify:tla:write`,
    );
    return driftMessages;
  }

  const actualEntries = fs.readdirSync(committedOutDir).sort();
  const expectedEntries = [...EXPECTED_OUT_FILES].sort();

  const missingFiles = expectedEntries.filter((f) => !actualEntries.includes(f));
  const extraFiles = actualEntries.filter((f) => !expectedEntries.includes(f));

  if (missingFiles.length > 0) {
    driftMessages.push(
      `[DRIFT] verification/tla/${modelName}/out/ is missing files: ${missingFiles.join(", ")}`,
    );
  }

  if (extraFiles.length > 0) {
    driftMessages.push(
      `[DRIFT] verification/tla/${modelName}/out/ contains unexpected files: ${extraFiles.join(", ")}`,
    );
  }

  for (const fileName of expectedEntries) {
    const committedPath = path.join(committedOutDir, fileName);
    const generatedPath = path.join(tmpModelOut, fileName);

    if (!fs.existsSync(committedPath)) {
      continue;
    }

    const committedStat = fs.statSync(committedPath);
    if (!committedStat.isFile()) {
      driftMessages.push(
        `[DRIFT] verification/tla/${modelName}/out/${fileName} is not a regular file.`,
      );
      continue;
    }

    const committedBytes = fs.readFileSync(committedPath);
    const generatedBytes = fs.readFileSync(generatedPath);
    if (Buffer.compare(committedBytes, generatedBytes) !== 0) {
      driftMessages.push(
        `[DRIFT] verification/tla/${modelName}/out/${fileName} differs from TLC output.`,
      );
    }
  }

  return driftMessages;
}

function main() {
  const parsed = parseCliMode(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`[ERROR] ${parsed.error}`);
    console.error("Usage: node verification/tla/verify-tla.mjs [--check | --write]");
    process.exit(2);
  }

  if (!fs.existsSync(STATECHART_BIN)) {
    console.error(`[ERROR] statechart binary not found at ${STATECHART_BIN}`);
    process.exit(2);
  }

  const childEnv = buildChildEnv();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "anyprojects-verify-tla-"));

  try {
    let worstFailureCode = 0;
    const allDriftMessages = [];

    for (const model of MODELS) {
      const tmpModelOut = path.join(tmpDir, model.name);
      const committedOutDir = path.join(__dirname, model.name, "out");

      console.log(`\n=== Checking TLA+ model: ${model.name} ===`);
      const exitCode = runStatechart(model, tmpModelOut, childEnv);
      if (exitCode !== 0) {
        worstFailureCode = worstFailureCode === 2 || exitCode === 2 ? 2 : 1;
        continue;
      }

      if (!verifyGeneratedArtifacts(model.name, tmpModelOut)) {
        worstFailureCode = 2;
        continue;
      }

      if (parsed.mode === "write") {
        syncCommittedOut(model.name, tmpModelOut, committedOutDir);
      } else {
        const drifts = checkCommittedOut(model.name, tmpModelOut, committedOutDir);
        allDriftMessages.push(...drifts);
      }
    }

    if (worstFailureCode !== 0) {
      process.exit(worstFailureCode);
    }

    if (parsed.mode === "check" && allDriftMessages.length > 0) {
      console.error("\nTLA+ artifact drift detected:");
      for (const msg of allDriftMessages) {
        console.error(`  ${msg}`);
      }
      console.error("\nRun `pnpm verify:tla:write` to regenerate committed artifacts.");
      process.exit(1);
    }

    if (parsed.mode === "write") {
      console.log("\nOK (wrote all TLA+ artifacts)");
    } else {
      console.log("\nOK (zero drift)");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
