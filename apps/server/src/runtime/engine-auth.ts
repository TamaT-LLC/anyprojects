import { AcpSessionClient, execProbeCommand } from "@anyprojects/acp-adapters";
import {
  ALL_ENGINE_IDS,
  type EngineAuthStatus,
  type EngineId,
  type EngineUsageSnapshot,
} from "@anyprojects/contracts";
import { type ShimmedProcess, spawnWithShim } from "@anyprojects/mcp-bridge";
import {
  engineLaunch,
  engineProfile,
  missingCodexProfile,
  type ProbeContext,
} from "./engine-launch.js";

type Evidence = Exclude<EngineAuthStatus["reason"], "unchecked">;
type ProbeResult = Evidence | undefined;

function parseStatus(
  engine: Exclude<EngineId, "antigravity">,
  code: number,
  stdout: string,
  stderr: string,
): ProbeResult {
  if (engine === "codex") {
    const line = stderr.trim() || stdout.trim();
    if (code === 0 && /^Logged in\b[^\r\n]*$/.test(line)) return "status_authenticated";
    if (code === 1 && line === "Not logged in") return "status_logged_out";
    return;
  }
  const json: unknown = JSON.parse(stdout);
  if (!json || typeof json !== "object") return;
  if (engine === "claude") {
    if (!("loggedIn" in json)) return;
    if (json.loggedIn === true && code === 0) return "status_authenticated";
    if (json.loggedIn === false && code === 1) return "status_logged_out";
    return;
  }
  if (code !== 0) return;
  const flag = "isAuthenticated" in json ? json.isAuthenticated : undefined;
  const status = "status" in json ? json.status : undefined;
  if (flag !== undefined && typeof flag !== "boolean") return;
  if (status !== undefined && status !== "authenticated" && status !== "unauthenticated") return;
  if (flag !== undefined && status !== undefined && flag !== (status === "authenticated")) return;
  if (flag === true || status === "authenticated") return "status_authenticated";
  if (flag === false || status === "unauthenticated") return "status_logged_out";
}

const commands = {
  claude: ["auth", "status"],
  codex: ["login", "status"],
  grok: ["whoami", "--format", "json"],
};

export async function probeEngineAuth(
  engine: EngineId,
  context: ProbeContext,
): Promise<ProbeResult> {
  const { resolver, stagger, cwd, timeoutMs = 8000 } = context;
  try {
    if (await missingCodexProfile(engine, resolver.env)) return "profile_dir_missing";
    const lease = await resolver.resolveForSession(engine, { cwd });
    try {
      if (lease.source === "unresolved") return "binary_unresolved";
      const { acp, env } = engineLaunch(engine, resolver.env, lease);
      await stagger.waitTurn(engine);
      if (engine !== "antigravity") {
        const command = lease.commandOverride ?? lease.executablePath;
        if (!command) return "binary_unresolved";
        const result = await execProbeCommand(
          command,
          [...(lease.commandArgs ?? []), ...commands[engine]],
          {
            cwd,
            envOverrides: env,
            assertCurrent: lease.assertCurrent,
            timeoutMs,
            maxBuffer: 64 * 1024,
            statusOnly: true,
          },
        );
        return parseStatus(engine, result.code, result.stdout, result.stderr);
      }
      let rejected = false;
      let processGroup: ShimmedProcess | undefined;
      const client = new AcpSessionClient({
        engine,
        cwd,
        env,
        defaultRequestTimeoutMs: timeoutMs,
        spec: { ...acp, args: [...acp.args, "--include-default-customizations=false"] },
        autoAllowMcpServers: [],
        spawner: (spec, childEnv, childCwd) => {
          lease.assertCurrent?.();
          processGroup = spawnWithShim({
            command: spec.command,
            args: spec.args,
            env: childEnv,
            cwd: childCwd,
            threadId: "auth-probe-antigravity",
            graceMs: 300,
            shimPath: context.shimPath,
          });
          return processGroup.child;
        },
        onRpcAuthRequired: () => {
          rejected = true;
        },
      });
      try {
        await client.initialize();
        await client.newSession({ cwd });
        return "session_new";
      } catch {
        return rejected ? "rpc_auth_required" : undefined;
      } finally {
        // --process-per-session の子孫も lease の解放前に回収する。
        await Promise.all([
          client.close({ timeoutMs: 1500, escalateSigkill: false }),
          processGroup?.stop(),
        ]);
      }
    } finally {
      lease.release();
    }
  } catch {
    // 出力や例外は外へ渡さない。設定不備・タイムアウト・クラッシュは証拠なし。
    return;
  }
}

function transition(
  engine: EngineId,
  previous: EngineAuthStatus,
  reason: Evidence,
): EngineAuthStatus {
  if (engine === "claude" && reason === "session_new") return previous;
  switch (reason) {
    case "profile_dir_missing":
      return previous.state === "unknown"
        ? { ...previous, reason, nextAction: "check_profile" }
        : previous;
    case "binary_unresolved":
      return { ...previous, reason, state: "not_installed", nextAction: "install" };
    case "rpc_auth_required":
    case "status_logged_out":
      return {
        ...previous,
        reason,
        state:
          previous.state === "authenticated" || previous.state === "reauth_required"
            ? "reauth_required"
            : "login_required",
        nextAction: "login",
      };
    case "status_authenticated":
    case "session_new":
    case "turn_completed":
      return { ...previous, reason, state: "authenticated", nextAction: "none" };
  }
}

export class EngineAuthTracker {
  private readonly entries = {} as Record<EngineId, EngineAuthStatus>;
  private readonly lastAttempt = new Map<EngineId, number>();
  constructor(
    env: NodeJS.ProcessEnv,
    private readonly probe: (engine: EngineId) => Promise<ProbeResult>,
    private readonly notify: () => void,
  ) {
    for (const engine of ALL_ENGINE_IDS) {
      this.entries[engine] = {
        state: "unknown",
        reason: "unchecked",
        nextAction: "refresh",
        profilePath: engineProfile(engine, env).displayPath,
        retention: "persist_profile_and_credential_store",
        importsOtherClients: false,
        checking: false,
      };
    }
  }

  snapshot(usage: EngineUsageSnapshot): EngineUsageSnapshot {
    return { ...usage, auth: { ...this.entries } };
  }

  record(engine: EngineId, evidence: "turn_completed" | "session_new" | "rpc_auth_required") {
    const next = transition(engine, this.entries[engine], evidence);
    if (next === this.entries[engine]) return;
    this.entries[engine] = next;
    queueMicrotask(this.notify);
  }

  refresh(engine: EngineId | undefined, force: boolean) {
    for (const id of engine ? [engine] : ALL_ENGINE_IDS) {
      const current = this.entries[id];
      const now = Date.now();
      const last = this.lastAttempt.get(id);
      if (current.checking || (last !== undefined && now - last < (force ? 3000 : 15000))) continue;
      this.lastAttempt.set(id, now);
      const started = { ...current, checking: true };
      this.entries[id] = started;
      void Promise.resolve()
        .then(() => this.probe(id))
        .catch(() => undefined)
        .then((result) => {
          // プローブ中に届いたセッションの証拠を古い結果で上書きしない。
          const latest = this.entries[id];
          const next = latest === started && result ? transition(id, latest, result) : latest;
          this.entries[id] = { ...next, checking: false };
          this.notify();
        });
    }
  }
}
