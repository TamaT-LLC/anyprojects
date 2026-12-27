import { chmod, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { AcpEngineError, AcpSessionClient } from "@anyprojects/acp-adapters";
import { type ShimmedProcess, spawnWithShim } from "@anyprojects/mcp-bridge";
import type { MainDb } from "../db/main-db.js";
import type { EngineBinaryResolver } from "../runtime/engine-binary-resolver.js";
import { GuideFailure } from "./failure.js";

const VERIFIED = { platform: "darwin", adapter: "0.119.0", cli: "2.1.354" } as const;

export function guideEnv(
  env: NodeJS.ProcessEnv,
  cli: string,
  scope: string,
  platform = process.platform,
) {
  const result: NodeJS.ProcessEnv = {
    CLAUDE_CODE_EXECUTABLE: cli,
    ELECTRON_RUN_AS_NODE: "1",
    ANYPROJECTS_PROCESS_SCOPE: scope,
  };
  const keys =
    platform === "win32"
      ? ["USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "ComSpec", "TEMP", "TMP"]
      : ["HOME", "USER", "TMPDIR", "LANG"];
  if (platform === "win32") result.NoDefaultCurrentDirectoryInExePath = "1";
  for (const key of ["PATH", "CLAUDE_CONFIG_DIR", ...keys]) {
    if (env[key]) result[key] = env[key];
  }
  return result;
}

export interface RunnerOptions {
  resolver: Pick<EngineBinaryResolver, "baseline">;
  db: Pick<MainDb, "recordProcess" | "deleteProcess">;
  scope: string;
  env: NodeJS.ProcessEnv;
  shimPath?: string;
}
export interface GuideJob {
  attemptId: string;
  triage?: { readonly onUsage: (tokens: number) => void };
  repoPath?: string;
  prompt: string;
  model?: string;
  signal: AbortSignal;
}
export async function runGuide(options: RunnerOptions, job: GuideJob): Promise<string> {
  const { adapter, bundled, cliVersion } = await options.resolver.baseline("claude");
  if (!bundled || !adapter) throw new GuideFailure("engine_unavailable");
  // baseline.packageVersion は SDK のバージョン。起動する ACP 自体を別途確認する。
  const manifest = await readFile(join(dirname(adapter), "..", "package.json"), "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => null);
  if (
    process.platform !== VERIFIED.platform ||
    manifest?.name !== "@agentclientprotocol/claude-agent-acp" ||
    manifest.version !== VERIFIED.adapter ||
    cliVersion !== VERIFIED.cli
  )
    throw new GuideFailure("engine_version_unverified");
  const temp = await realpath(tmpdir());
  if (!job.triage) {
    if (!job.repoPath) throw new GuideFailure("engine_unavailable");
    const root = await realpath(job.repoPath);
    if (temp === root || temp.startsWith(root + sep) || root === sep)
      throw new GuideFailure("engine_unavailable");
  }
  job.signal.throwIfAborted();
  const cwd = await mkdtemp(join(temp, "anyprojects-guide-"));
  const threadId = job.triage ? `triage:${job.attemptId}` : `review-guide:${job.attemptId}`;
  let child: ShimmedProcess | undefined;
  let attempted = false;
  let output = "";
  const env = guideEnv(options.env, bundled.path, options.scope);
  if (job.triage) env.ANYPROJECTS_READ_ONLY = "1";
  const client = new AcpSessionClient({
    engine: "claude",
    cwd,
    autoAllowMcpServers: [],
    clientCapabilities: {},
    spec: { engine: "claude", command: process.execPath, args: [adapter] },
    spawner: (spec) => {
      job.signal.throwIfAborted();
      child = spawnWithShim({
        command: spec.command,
        args: spec.args,
        cwd,
        env,
        threadId,
        ...(options.shimPath ? { shimPath: options.shimPath } : {}),
      });
      const { pid, pgid, startTime } = child;
      options.db.recordProcess({
        pid,
        pgid,
        startTime,
        threadId,
        engine: "claude",
        recordedAt: Date.now(),
      });
      return child.child;
    },
    onInteractionAttempt: () => {
      attempted = true;
      // 同一フレームで登録される未応答の要求にも close() がキャンセルを返す。
      queueMicrotask(stop);
    },
    onEvent: (event) => {
      if (job.triage && event.type === "PermissionRequested")
        client.resolvePermission(event.requestId, { decision: "denied" });
      if (job.triage && event.type === "TurnEnded" && event.turnUsage)
        job.triage.onUsage(
          event.turnUsage.reduce(
            (n, r) =>
              n +
              (r.uncachedInputTokens ?? Math.max(0, r.inputTokens - r.cachedTokens)) +
              r.outputTokens,
            0,
          ),
        );
      if (event.type === "TextDelta")
        output = job.triage ? (output + event.text).slice(0, 1025) : output + event.text;
    },
  });
  function stop() {
    void client.close({ escalateSigkill: false });
    child?.closeLifeline();
  }
  job.signal.addEventListener("abort", stop, { once: true });
  try {
    await chmod(cwd, 0o700);
    job.signal.throwIfAborted();
    await client.initialize();
    await client.newSession({
      cwd,
      mcpServers: [],
      _meta: {
        claudeCode: {
          options: {
            tools: [],
            strictMcpConfig: true,
            settingSources: [],
            persistSession: false,
            promptSuggestions: false,
            extraArgs: { "safe-mode": null, "disable-slash-commands": null },
          },
        },
      },
    });
    if (job.model && !(await client.setModel(job.model)).applied)
      throw new GuideFailure("engine_error");
    const result = await client.prompt({ prompt: job.prompt, timeoutMs: 0 });
    if (result.stopReason !== "end_turn") throw new GuideFailure("engine_error");
  } catch (error) {
    if (attempted) throw new GuideFailure("tool_attempted");
    // RPC エラーは AcpSessionClient 内の classifyAcpError で分類済み。
    if (error instanceof AcpEngineError) {
      if (error.kind === "AuthExpiredError") throw new GuideFailure("auth_required");
      if (error.kind === "TimeoutError") throw new GuideFailure("timeout");
    }
    throw new GuideFailure("engine_error");
  } finally {
    job.signal.removeEventListener("abort", stop);
    try {
      await Promise.all([client.close({ escalateSigkill: false }), child?.stop(2000)]);
      if (child) options.db.deleteProcess(child.pid);
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  if (attempted) throw new GuideFailure("tool_attempted");
  job.signal.throwIfAborted();
  return output;
}
