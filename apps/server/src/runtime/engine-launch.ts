import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  buildUnresolvedEngineSpawnSpec,
  type EngineSpawnOptions,
  type EngineSpawnSpec,
  type EngineSpawnStagger,
  isCliQuotaEngine,
  probeEngineQuota,
} from "@anyprojects/acp-adapters";
import type { EngineId } from "@anyprojects/contracts";
import type { BinaryLease, EngineBinaryResolver } from "./engine-binary-resolver.js";

export function engineHome(env: NodeJS.ProcessEnv) {
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  return resolve(home?.trim() ? home : homedir());
}
export function engineProfile(engine: EngineId, env: NodeJS.ProcessEnv) {
  const home = engineHome(env);
  const key =
    engine === "claude"
      ? "CLAUDE_CONFIG_DIR"
      : engine === "codex"
        ? "CODEX_HOME"
        : engine === "grok"
          ? "GROK_HOME"
          : undefined;
  const explicit = key && env[key];
  const path = explicit
    ? resolve(explicit)
    : join(home, engine === "antigravity" ? ".gemini/antigravity-cli" : `.${engine}`);
  return {
    path,
    displayPath:
      path === home
        ? "~"
        : path.startsWith(home + sep)
          ? `~${path.slice(home.length)}`
          : "custom-profile",
    overrides: key && explicit ? { [key]: path } : {},
  };
}

// lease はセッションまたは各プローブが所有する。shim の実体への置換は行わない。
export function engineLaunch(
  engine: EngineId,
  env: NodeJS.ProcessEnv,
  lease?: BinaryLease,
  options?: EngineSpawnOptions,
) {
  const base = buildUnresolvedEngineSpawnSpec(engine, options);
  const acp: EngineSpawnSpec = lease?.commandOverride
    ? {
        engine,
        command: lease.commandOverride,
        args: [...(lease.commandArgs ?? []), ...base.args],
      }
    : base;
  return {
    acp,
    env: { ...env, ...engineProfile(engine, env).overrides, ...lease?.envOverrides },
  };
}

const loginArgs = {
  antigravity: ["acp", "--login"],
  claude: ["auth", "login"],
  codex: ["login", "--device-auth"],
  grok: ["login", "--device-auth"],
};

export function engineAuthLaunch(
  engine: EngineId,
  env: NodeJS.ProcessEnv,
  lease: BinaryLease,
  login: boolean,
  geminiDir?: string,
) {
  const command = lease.commandOverride ?? lease.executablePath;
  if (!command || lease.source === "unresolved") return;
  // agy logout はプロファイルを指定できない。管理時は ACP のみを使う。
  if (engine === "antigravity" && !login && geminiDir !== undefined) {
    if (!geminiDir.trim()) return;
    const { acp, env: profileEnv } = engineLaunch(engine, env, lease, { geminiDir });
    return {
      command,
      args: [...acp.args, "--include-default-customizations=false"],
      env: profileEnv,
      acpLogout: true,
    };
  }
  const args = login ? loginArgs[engine] : engine === "claude" ? ["auth", "logout"] : ["logout"];
  return {
    command,
    args: [
      ...(lease.commandArgs ?? []),
      ...args,
      ...(login && engine === "antigravity" && geminiDir ? ["--gemini-dir", geminiDir] : []),
    ],
    env: engineLaunch(engine, env, lease).env,
  };
}

export async function probeOptions(
  engine: EngineId,
  context: ProbeContext,
): Promise<EngineSpawnOptions> {
  const geminiDir =
    engine === "antigravity" ? await context.antigravityMcp?.probeDirectory() : undefined;
  return geminiDir ? { geminiDir } : {};
}
export interface ProbeContext {
  readonly accounts?: import("./engine-accounts.js").EngineAccountService;
  readonly antigravityMcp?: Pick<
    import("./antigravity-mcp-profile.js").AntigravityMcpProfileService,
    "probeDirectory"
  > & { readonly generation?: number };
  readonly resolver: EngineBinaryResolver;
  readonly stagger: EngineSpawnStagger;
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly shimPath?: string | undefined;
}

export function probeEnv(engine: EngineId, context: ProbeContext) {
  const env = context.resolver.env;
  return context.accounts?.resolveProfile(engine, env).env ?? env;
}

export async function missingCodexProfile(engine: EngineId, env: NodeJS.ProcessEnv) {
  if (engine !== "codex" || !env["CODEX_HOME"]) return false;
  try {
    return !(await stat(engineProfile(engine, env).path)).isDirectory();
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    throw err;
  }
}

export async function probeResolvedQuota(
  engine: EngineId,
  context: ProbeContext,
  isBusy: () => boolean,
) {
  const { resolver, cwd, stagger } = context;
  try {
    const revision = context.accounts?.generation(engine);
    const antigravityRevision =
      engine === "antigravity" ? context.antigravityMcp?.generation : undefined;
    const profileChanged = () =>
      revision !== context.accounts?.generation(engine) ||
      (engine === "antigravity" && antigravityRevision !== context.antigravityMcp?.generation);
    const profileEnv = probeEnv(engine, context);
    if (await missingCodexProfile(engine, profileEnv)) throw new Error();
    const lease = await resolver.resolveForSession(engine, { cwd });
    try {
      if (lease.source === "unresolved") throw new Error();
      const { acp, env } = engineLaunch(
        engine,
        profileEnv,
        lease,
        await probeOptions(engine, context),
      );
      await stagger.waitTurn(engine);
      if (profileChanged()) throw new Error();
      if (!isCliQuotaEngine(engine) && isBusy()) throw new Error();
      const result = await probeEngineQuota(engine, {
        cwd,
        spec: {
          ...acp,
          env,
          args:
            engine === "antigravity"
              ? [...acp.args, "--include-default-customizations=false"]
              : acp.args,
        },
        cli: { engine, command: acp.command, args: lease.commandArgs ?? [], env },
        assertCurrent: lease.assertCurrent,
        shouldAbortFallback: () => isBusy() || profileChanged(),
        spawnStagger: stagger,
      });
      if (result.ok) return result;
    } finally {
      lease.release();
    }
  } catch {
    // CLI の stderr、RPC 本文、実行パスを利用量のエラーに含めない。
  }
  throw new Error("Quota probe failed");
}
