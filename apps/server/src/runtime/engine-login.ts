import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { AcpSessionClient, execProbeCommand } from "@anyprojects/acp-adapters";
import {
  ENGINE_LOGIN,
  type EngineAuthAction,
  type EngineAuthFailure,
  type EngineAuthResult,
  type EngineId,
  type EngineLoginView,
  isEngineAuthorizationUrl,
  isEngineUserCode,
  isValidEngineInput,
  supportsEngineLogin,
} from "@anyprojects/contracts";
import { PROCESS_SCOPE_ENV, type ShimmedProcess, spawnWithShim } from "@anyprojects/mcp-bridge";
import type { MainDb } from "../db/main-db.js";
import type { EngineAuthTracker } from "./engine-auth.js";
import {
  engineAuthLaunch,
  missingCodexProfile,
  type ProbeContext,
  probeEnv,
} from "./engine-launch.js";
import { SecretInputBroker } from "./secret-input-broker.js";

interface LoginOptions extends ProbeContext {
  readonly antigravityMcp?: Pick<
    import("./antigravity-mcp-profile.js").AntigravityMcpProfileService,
    "captureAuthTarget" | "probeDirectory"
  >;
  hostId: string;
  hostName: string;
  processScope: string;
  db: Pick<MainDb, "recordProcess" | "deleteProcess">;
  tracker: Pick<EngineAuthTracker, "recheck">;
  beforeSwitch?(engine: EngineId): void;
  accountsUpdated?(engine: EngineId, switched: boolean): void;
  busy(engine: EngineId): boolean;
  beginChange(engine: EngineId): (() => void) | undefined;
  running(): boolean;
  recycle(engine: EngineId): Promise<void>;
  notify(owner: string, view: EngineLoginView): void;
  deadlines?: Partial<typeof deadlines>;
}

const deadlines = {
  starting: 30000,
  awaiting_input: 600000,
  awaiting_browser: 600000,
  submitting: 60000,
  logout: 15000,
  removeLogout: 5000,
  shutdown: 5000,
};
type Phase = "starting" | "awaiting_input" | "awaiting_browser" | "submitting";
type Outcome = Pick<EngineLoginView, "state" | "failure" | "verified">;
interface Operation {
  target: ReturnType<NonNullable<LoginOptions["antigravityMcp"]>["captureAuthTarget"]> | undefined;
  owner: string;
  login: boolean;
  spawned?: boolean;
  view: EngineLoginView;
  timer?: NodeJS.Timeout;
  stop: (outcome: Outcome) => void;
  stopped: Promise<Outcome>;
  probe?: AbortController;
  releaseChange?: (() => void) | undefined;
  outcome?: Outcome;
  done: Promise<EngineAuthResult>;
}

function failure(failure: EngineAuthFailure): EngineAuthResult {
  return { ok: false, failure };
}

export class EngineLoginService {
  private readonly changing = new Map<EngineId, Promise<void>>();
  private readonly active = new Map<EngineId, Operation>();
  private readonly broker = new SecretInputBroker();
  private readonly limits;
  private closed = false;

  constructor(private readonly options: LoginOptions) {
    this.limits = { ...deadlines, ...options.deadlines };
  }

  private unavailable(engine: EngineId): EngineAuthFailure | undefined {
    if (this.closed || !this.options.running()) return "daemon_draining";
    if (this.options.busy(engine)) return "engine_busy";
  }

  async request(
    owner: string,
    requestedBy: string,
    action: EngineAuthAction,
  ): Promise<EngineAuthResult> {
    const current = [...this.active.values()].find((op) => op.login && op.owner === owner);
    const login = current?.outcome ? undefined : current;
    if (action.kind === "resume") return { ok: true, session: login?.view ?? null };
    if (action.kind === "cancel" || action.kind === "submit") {
      if (!login || login.view.sessionId !== action.sessionId) return failure("input_unavailable");
      if (action.kind === "cancel") {
        if (!login.view.committed) login.stop({ state: "cancelled" });
        return login.done;
      }
      if (login.view.state !== "awaiting_input" || !isValidEngineInput(action.input))
        return failure("input_unavailable");
      const blocked = this.unavailable(login.view.engine);
      if (blocked) return failure(blocked);
      const release = this.options.beginChange(login.view.engine);
      if (!release) return failure("engine_busy");
      login.releaseChange = release;
      const error = await this.broker.submit(this.binding(login), action.input);
      if (error && login.view.state === "awaiting_input") {
        release();
        delete login.releaseChange;
      }
      return error ? failure(error) : { ok: true };
    }
    const engine = action.engine;
    const blocked = this.unavailable(engine);
    if (blocked) return failure(blocked);
    if (
      this.changing.has(engine) ||
      this.active.has(engine) ||
      (action.kind === "start" && current)
    )
      return failure("in_progress");
    if (action.kind !== "start" && action.kind !== "logout") {
      const { accounts, resolver } = this.options;
      if (!accounts || engine === "antigravity") return failure("unsupported");
      const release = this.options.beginChange(engine);
      if (!release) return failure("engine_busy");
      // 削除時のログアウト中に終了しても、登録簿の更新前にホストのロックを解放しない。
      let done!: () => void;
      this.changing.set(
        engine,
        new Promise<void>((resolve) => {
          done = resolve;
        }),
      );
      try {
        const previous = accounts.activeId(engine);
        const error = await accounts.update(
          action,
          resolver.env,
          async () => {
            await this.options.recycle(engine);
            if (this.closed || !this.options.running()) throw new Error("Host stopping");
            this.options.beforeSwitch?.(engine);
          },
          (id) =>
            this.logoutForRemoval(engine, id).catch(() => {
              // CLI 不在・ログアウト済み・タイムアウトでもプロファイルの削除は続行する。
            }),
        );
        if (!error || error === "account_update_failed")
          this.options.accountsUpdated?.(engine, previous !== accounts.activeId(engine));
        return error ? failure(error) : { ok: true };
      } catch {
        return failure("account_update_failed");
      } finally {
        this.changing.delete(engine);
        done();
        release();
      }
    }
    const startedAt = Date.now();
    let resolveStop: (outcome: Outcome) => void;
    const stopped = new Promise<Outcome>((resolve) => {
      resolveStop = resolve;
    });
    let target: Operation["target"];
    try {
      if (engine === "antigravity") target = this.options.antigravityMcp?.captureAuthTarget();
    } catch {
      return failure("profile_dir_missing");
    }
    const op: Operation = {
      target,
      owner,
      login: action.kind === "start",
      stopped,
      view: {
        sessionId: randomUUID(),
        engine,
        state: "starting",
        purpose: "engine_login",
        hostName: this.options.hostName,
        requestedBy,
        startedAt,
        expiresAt: startedAt + this.limits.starting,
      },
      stop: (outcome) => {
        if (op.outcome) return;
        // CLI 正常終了後は認証変更を取り消せない。確認の打ち切りだけを伝える。
        if (
          op.view.committed &&
          outcome.state !== "succeeded" &&
          outcome.failure !== "not_authenticated"
        )
          outcome = { state: "succeeded", verified: false };
        op.outcome = outcome;
        op.probe?.abort();
        this.broker.close(op.view.sessionId);
        clearTimeout(op.timer);
        resolveStop(outcome);
      },
      done: Promise.resolve({ ok: false }),
    };
    this.active.set(engine, op);
    this.arm(op, "starting");
    op.done = this.run(op);
    return op.login ? { ok: true, session: op.view } : op.done;
  }

  private arm(op: Operation, phase: Phase, authorizationUrl?: string, userCode?: string) {
    clearTimeout(op.timer);
    const ms = !op.login && phase === "submitting" ? this.limits.logout : this.limits[phase];
    const { authorizationUrl: _url, userCode: _code, ...base } = op.view;
    op.view = {
      ...base,
      state: phase,
      expiresAt: Date.now() + ms,
      ...(authorizationUrl ? { authorizationUrl } : {}),
      ...(userCode ? { userCode } : {}),
    };
    op.timer = setTimeout(() => op.stop({ state: "timed_out" }), ms);
  }

  private binding({ view, owner }: Operation) {
    return {
      sessionId: view.sessionId,
      hostId: this.options.hostId,
      engine: view.engine,
      purpose: view.purpose,
      owner,
      expiresAt: view.expiresAt,
    };
  }

  // OS の資格情報も破棄できるよう、削除対象のディレクトリが存在する間に実行する。
  private async logoutForRemoval(engine: EngineId, id: string) {
    const { accounts, resolver, cwd, stagger } = this.options;
    if (!accounts || id === "default" || engine === "antigravity") return;
    const timeoutMs = this.limits.removeLogout;
    const signal = AbortSignal.timeout(timeoutMs);
    const deadline = new Promise<undefined>((resolve) => {
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    const pending = resolver.resolveForSession(engine, { cwd });
    const lease = await Promise.race([pending, deadline]);
    if (!lease) {
      void pending.then((late) => late.release()).catch(() => undefined);
      return;
    }
    try {
      if (lease.source === "unresolved") return;
      await Promise.race([stagger.waitTurn(engine), deadline]);
      if (signal.aborted || this.closed || !this.options.running()) return;
      const profile = accounts.resolveProfile(engine, resolver.env, id);
      const launch = engineAuthLaunch(engine, profile.env, lease, false);
      if (!launch) return;
      await execProbeCommand(launch.command, launch.args, {
        cwd,
        envOverrides: launch.env,
        assertCurrent: lease.assertCurrent,
        timeoutMs,
        signal,
        sigkillGraceMs: 300,
        maxBuffer: 64 * 1024,
        statusOnly: true,
      });
    } finally {
      lease.release();
    }
  }

  private async execute(op: Operation): Promise<EngineAuthFailure | undefined> {
    const { engine } = op.view;
    const { resolver, cwd, stagger, db } = this.options;
    await this.options.accounts?.prepare(engine);
    const profileEnv = probeEnv(engine, this.options);
    if (await missingCodexProfile(engine, profileEnv)) return "profile_dir_missing";
    if (op.outcome) return;
    const pending = resolver.resolveForSession(engine, { cwd });
    const lease = await Promise.race([pending, op.stopped.then(() => undefined)]);
    if (!lease) {
      // 解決中の取消しでは、後から確定した lease も一度だけ解放する。
      void pending.then((late) => late.release()).catch(() => undefined);
      return;
    }
    try {
      await Promise.race([stagger.waitTurn(engine), op.stopped]);
      if (op.outcome) return;
      // Codex はログイン開始時点で既存認証を消すため、起動前から排他する。
      if (!op.login || engine === "codex") {
        const blocked = this.unavailable(engine);
        if (blocked) return blocked;
        const release = this.options.beginChange(engine);
        if (!release) return "engine_busy";
        op.releaseChange = release;
        await Promise.race([this.options.recycle(engine), op.stopped]);
        if (await missingCodexProfile(engine, profileEnv)) return "profile_dir_missing";
      }
      const dir = op.target?.geminiDir;
      if (op.target && (await this.options.antigravityMcp?.probeDirectory()) !== dir)
        return "profile_dir_missing";
      const launch = engineAuthLaunch(engine, probeEnv(engine, this.options), lease, op.login, dir);
      if (!launch) return "binary_unresolved";
      if (op.outcome) return;
      if (this.closed || !this.options.running()) return "daemon_draining";
      if (!op.releaseChange && this.options.busy(engine)) return "engine_busy";
      lease.assertCurrent?.();
      const threadId = `engine-login:${op.view.sessionId}`;
      const proc = spawnWithShim({
        ...launch,
        threadId,
        cwd,
        graceMs: 300,
        shimPath: this.options.shimPath,
        env: { ...launch.env, [PROCESS_SCOPE_ENV]: this.options.processScope },
      });
      try {
        op.spawned = true;
        db.recordProcess({
          pid: proc.pid,
          pgid: proc.pgid,
          startTime: proc.startTime,
          threadId,
          engine,
          recordedAt: Date.now(),
        });
        if (op.login) this.readPrompt(op, proc);
        else {
          this.arm(op, "submitting");
          if (launch.acpLogout) {
            const client = new AcpSessionClient({
              engine,
              cwd,
              spec: { engine, command: launch.command, args: launch.args },
              spawner: () => proc.child,
              defaultRequestTimeoutMs: this.limits.logout,
            });
            try {
              await Promise.race([client.initializeAndLogout(), op.stopped]);
            } finally {
              clearTimeout(op.timer);
              await client.close({ timeoutMs: 300, escalateSigkill: false });
            }
            return;
          }
          proc.child.stdout.resume();
          proc.child.stderr.resume();
        }
        const exit = await Promise.race([proc.exited, op.stopped.then(() => undefined)]);
        if (!op.login) clearTimeout(op.timer);
        if (exit && (exit.code !== 0 || op.view.state === "starting"))
          return op.login ? "process_exited" : "logout_failed";
        if (exit && op.login && !op.outcome) {
          // Claude は貼り付け前にブラウザからのコールバックで完了することもある。
          this.broker.close(op.view.sessionId);
          if (op.view.state !== "submitting") this.arm(op, "submitting");
          op.view = { ...op.view, committed: true };
          this.options.notify(op.owner, op.view);
          op.releaseChange ??= this.options.beginChange(engine);
        }
      } finally {
        await proc.stop();
        db.deleteProcess(proc.pid);
      }
    } finally {
      lease.release();
    }
  }

  private async run(op: Operation): Promise<EngineAuthResult> {
    const { engine } = op.view;
    const fail = (failure: EngineAuthFailure) => op.stop({ state: "failed", failure });
    const { tracker } = this.options;
    try {
      const error = await this.execute(op);
      if (error) fail(error);
      if (op.view.committed) await Promise.race([this.options.recycle(engine), op.stopped]);
      if (!op.outcome) {
        op.probe = new AbortController();
        const evidence = await Promise.race([
          tracker.recheck(engine, !op.login, op.probe.signal),
          op.stopped.then(() => undefined),
        ]);
        const verified = evidence === "session_new" || evidence === "status_authenticated";
        if (op.login && (evidence === "rpc_auth_required" || evidence === "status_logged_out"))
          fail("not_authenticated");
        else if (!op.login && verified) fail("logout_failed");
        else op.stop({ state: "succeeded", verified });
      }
    } catch {
      fail(
        op.view.state === "starting"
          ? "binary_unresolved"
          : op.login
            ? "process_exited"
            : "logout_failed",
      );
    }
    const outcome = await op.stopped;
    const interrupted = op.login && op.spawned && !op.view.committed;
    try {
      if (interrupted && engine === "codex") await this.options.recycle(engine);
    } catch {
      // 回収に失敗しても排他を解放し、認証状態を再確認する。
    } finally {
      op.target?.release();
      op.releaseChange?.();
      this.active.delete(engine);
    }
    if (!op.login)
      return outcome.state === "succeeded"
        ? { ok: true }
        : failure(outcome.failure ?? "logout_failed");
    const { authorizationUrl: _url, userCode: _code, ...base } = op.view;
    const session = { ...base, ...outcome };
    this.options.notify(op.owner, session);
    if (interrupted && !this.closed) {
      // 世代管理は tracker 側。Codex は確認不能でも起動前の認証済み表示を残さない。
      void tracker.recheck(engine, engine === "codex").catch(() => undefined);
    }
    return { ok: true, session };
  }

  private readPrompt(op: Operation, { child }: ShimmedProcess) {
    const reject = () => op.stop({ state: "failed", failure: "unexpected_output" });
    const broken = () => op.stop({ state: "failed", failure: "process_exited" });
    child.stdin.on("error", broken);
    const { engine } = op.view;
    if (!supportsEngineLogin(engine)) return reject();
    let total = 0;
    let url: string | undefined;
    let code: string | undefined;
    let guideSeen = false;
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("error", broken);
      let pending = "";
      let expectCode = false;
      stream.on("data", (chunk: Buffer) => {
        if (op.outcome || op.view.state === "submitting") return;
        if (op.view.state !== "starting" && ENGINE_LOGIN[engine] === "input") return;
        total += chunk.length;
        if (total > 65536) return reject();
        // URL は空白で確定する。Codex は案内文とコードを行単位で検証する。
        const parts = (pending + chunk.toString("utf8")).split(
          engine === "codex" ? /[\r\n]/ : /\s+/,
        );
        pending = parts.pop() ?? "";
        for (const raw of parts) {
          const line = stripVTControlCharacters(raw).trim();
          if (!line) continue;
          const urls = line.match(/(?:[a-z][a-z\d+.-]{0,24}:\/\/|javascript:)\S*/gi);
          if (urls) {
            if (url || urls.length !== 1 || !isEngineAuthorizationUrl(engine, urls[0]))
              return reject();
            url = urls[0];
          }
          if (engine !== "codex") continue;
          if (expectCode) {
            if (!isEngineUserCode(line)) return reject();
            code = line;
            expectCode = false;
          } else if (/\bone-time code\b/i.test(line)) {
            if (guideSeen) return reject();
            guideSeen = true;
            expectCode = true;
          } else if (code && isEngineUserCode(line)) return reject();
        }
        if (op.view.state !== "starting" || !url || (engine === "codex" && !code)) return;
        if (ENGINE_LOGIN[engine] === "browser") {
          this.arm(op, "awaiting_browser", url, code);
          this.options.notify(op.owner, op.view);
          return;
        }
        this.arm(op, "awaiting_input", url);
        this.broker.open(this.binding(op), async (bytes) => {
          this.arm(op, "submitting");
          this.options.notify(op.owner, op.view);
          if (op.outcome) throw new Error("input_unavailable");
          // 改行は別に書く。秘密のコピーや stdin の EOF は作らない。
          await new Promise<void>((resolve, reject) => {
            child.stdin.write(bytes, (error) => {
              if (error) return reject();
              child.stdin.write("\n", (error) => (error ? reject() : resolve()));
            });
          }).catch(() => {
            broken();
            throw new Error("input_unavailable");
          });
        });
        this.options.notify(op.owner, op.view);
      });
    }
  }

  revoke(owner: string) {
    for (const op of this.active.values())
      if (op.owner === owner && !op.view.committed) op.stop({ state: "cancelled" });
  }

  checkOwners(active: (owner: string) => boolean) {
    for (const op of this.active.values()) if (!active(op.owner)) this.revoke(op.owner);
  }

  drain() {
    for (const op of this.active.values())
      if (op.view.state !== "submitting") op.stop({ state: "cancelled" });
  }

  async shutdown() {
    this.closed = true;
    this.drain();
    this.broker.closeAll();
    const timer = setTimeout(() => {
      for (const op of this.active.values()) op.stop({ state: "cancelled" });
    }, this.limits.shutdown);
    try {
      await Promise.all([
        ...this.changing.values(),
        ...[...this.active.values()].map((op) => op.done),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
