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
  probeEnv,
  probeOptions,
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
  signal?: AbortSignal,
): Promise<ProbeResult> {
  const { resolver, stagger, cwd, timeoutMs = 8000 } = context;
  try {
    const revision = context.accounts?.generation(engine);
    const profileEnv = probeEnv(engine, context);
    if (await missingCodexProfile(engine, profileEnv)) return "profile_dir_missing";
    signal?.throwIfAborted();
    const lease = await resolver.resolveForSession(engine, { cwd });
    try {
      signal?.throwIfAborted();
      if (lease.source === "unresolved") return "binary_unresolved";
      const { acp, env } = engineLaunch(
        engine,
        profileEnv,
        lease,
        await probeOptions(engine, context),
      );
      await stagger.waitTurn(engine);
      if (revision !== context.accounts?.generation(engine)) return;
      signal?.throwIfAborted();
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
            ...(signal ? { signal } : {}),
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
          signal?.throwIfAborted();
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
      const abort = () => processGroup?.closeLifeline();
      signal?.addEventListener("abort", abort, { once: true });
      try {
        await client.initialize();
        signal?.throwIfAborted();
        await client.newSession({ cwd });
        return "session_new";
      } catch {
        return rejected ? "rpc_auth_required" : undefined;
      } finally {
        signal?.removeEventListener("abort", abort);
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
    case "logged_out":
      return { ...previous, reason, state: "login_required", nextAction: "login" };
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
  private readonly generations = new Map<EngineId, number>();
  private readonly lastAttempt = new Map<EngineId, number>();
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly probe: (engine: EngineId, signal?: AbortSignal) => Promise<ProbeResult>,
    private readonly notify: () => void,
    managed = false,
    private readonly accounts?: ProbeContext["accounts"],
  ) {
    for (const engine of ALL_ENGINE_IDS) {
      this.entries[engine] = {
        state: "unknown",
        reason: "unchecked",
        nextAction: "refresh",
        profilePath:
          managed && engine === "antigravity"
            ? "antigravity-profile/antigravity-cli"
            : (accounts?.resolveProfile(engine, env).displayPath ??
              engineProfile(engine, env).displayPath),
        retention: "persist_profile_and_credential_store",
        importsOtherClients: false,
        checking: false,
      };
    }
  }

  remember(engine: EngineId) {
    this.accounts?.remember(engine, this.entries[engine].state);
  }

  changeAccount(engine: EngineId) {
    if (!this.accounts) return;
    this.entries[engine] = {
      ...this.entries[engine],
      state: this.accounts.lastState(engine) ?? "unknown",
      reason: "unchecked",
      nextAction: "refresh",
      profilePath: this.accounts.resolveProfile(engine, this.env).displayPath,
      checking: false,
    };
    void this.recheck(engine);
  }

  changeAntigravityProfile(managed: boolean) {
    this.entries.antigravity = {
      ...this.entries.antigravity,
      state: "unknown",
      reason: "unchecked",
      nextAction: "refresh",
      checking: false,
      profilePath: managed
        ? "antigravity-profile/antigravity-cli"
        : engineProfile("antigravity", this.env).displayPath,
    };
    void this.recheck("antigravity");
  }
  snapshot(usage: EngineUsageSnapshot): EngineUsageSnapshot {
    return {
      ...usage,
      auth: { ...this.entries },
      ...(this.accounts ? { accounts: this.accounts.snapshot(this.env, this.entries) } : {}),
    };
  }

  record(
    engine: EngineId,
    evidence: "turn_completed" | "session_new" | "rpc_auth_required",
    generation = this.accounts?.generation(engine),
    accountId = this.accounts?.activeId(engine),
  ) {
    if (
      this.accounts &&
      engine !== "antigravity" &&
      generation !== this.accounts.generation(engine)
    )
      return;
    if (this.accounts && accountId && accountId !== this.accounts.activeId(engine)) {
      if (!this.accounts.hasAccount(engine, accountId)) return;
      const state = this.accounts.lastState(engine, accountId) ?? "unknown";
      const next = transition(engine, { ...this.entries[engine], state }, evidence);
      this.accounts.remember(engine, next.state, accountId);
      if (state !== next.state) queueMicrotask(this.notify);
      return;
    }
    const next = transition(engine, this.entries[engine], evidence);
    this.accounts?.remember(engine, next.state, accountId);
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
      void this.recheck(id);
    }
  }

  async recheck(engine: EngineId, loggedOut = false, signal?: AbortSignal): Promise<ProbeResult> {
    const revision = this.accounts?.generation(engine);
    const generation = (this.generations.get(engine) ?? 0) + 1;
    this.generations.set(engine, generation);
    this.lastAttempt.set(engine, Date.now());
    const previous = this.entries[engine];
    const started = {
      ...(loggedOut ? transition(engine, previous, "logged_out") : previous),
      checking: true,
    };
    this.entries[engine] = started;
    const result = await Promise.resolve()
      .then(() => this.probe(engine, signal))
      .catch(() => undefined);
    if (
      this.generations.get(engine) !== generation ||
      revision !== this.accounts?.generation(engine)
    )
      return;
    const latest = this.entries[engine];
    const evidence = latest === started && !signal?.aborted ? result : undefined;
    const next = evidence ? transition(engine, latest, evidence) : latest;
    this.entries[engine] = { ...next, checking: false };
    this.notify();
    return evidence;
  }
}
