import { randomUUID } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Readable } from "node:stream";
import {
  CHAT_SCOPE,
  cleanToolOutput,
  isHidden,
  isPrivilegedRequestAction,
  isValidPrivilegedArgv,
  isValidPrivilegedReason,
  type MutableInput,
  type PrivilegedCommand,
  type PrivilegedCommandFailure,
  type PrivilegedCommandPhase,
  type PrivilegedCommandSummary,
  type PrivilegedRequestAction,
  type PrivilegedResult,
  type PrivilegedSessionView,
  privilegedRequestDigest,
} from "@anyprojects/contracts";
import {
  type ShimmedProcess,
  type SpawnWithShimOptions,
  spawnWithShim,
} from "@anyprojects/mcp-bridge";
import { EventSink } from "../db/event-sink.js";
import type { MainDb } from "../db/main-db.js";
import { resolveThreadTrustLevel } from "../orchestrator/evidence.js";
import { isWithinDirectory, overlapsDaemonSecrets } from "../security/secret-paths.js";
import type { CommandQueue } from "./command-queue.js";
import { type PrivilegedAskpass, prepareAskpass } from "./privileged-askpass.js";
import { SecretInputBroker } from "./secret-input-broker.js";

type Caller = { threadId: string; projectId: string };
type Identity = { operationId: string; projectId: string };
type Spawn = (options: SpawnWithShimOptions & { stdinMode: "ignore" }) => ShimmedProcess<null>;
interface Options {
  queue: CommandQueue;
  db: MainDb;
  dataDir: string;
  hostId: string;
  notify?: (owner: string, session: PrivilegedSessionView) => void;
  sudoPath?: string;
  verifyExecutable?: (file: string) => boolean;
  spawn?: Spawn;
  isSafeMode: () => boolean;
  deadlines?: { secret?: number; cancelling?: number; output?: number; shutdown?: number };
}
interface Operation extends Identity {
  root: () => string | undefined;
  granted: () => boolean;
  owner?: string;
  authorized?: () => boolean;
  phase?: PrivilegedCommandPhase;
  expiresAt?: number;
  timer?: NodeJS.Timeout;
  askpass?: PrivilegedAskpass;
  spawned?: boolean;
  authenticated?: boolean;
  submissionFailed?: boolean;
  cancelled?: "expired" | "cancelled" | "askpass_protocol_error";
  closing?: boolean;
}

function failure(failure: PrivilegedCommandFailure): PrivilegedResult {
  return { ok: false, failure };
}
function errorCode(error: unknown, fallback: PrivilegedCommandFailure): PrivilegedCommandFailure {
  if (error instanceof Error)
    switch (error.message) {
      case "thread_busy":
      case "limit_reached":
      case "forbidden":
      case "expired":
      case "daemon_draining":
      case "mutable_input_changed":
      case "askpass_protocol_error":
        return error.message;
    }
  return fallback;
}
function verifyExecutable(file: string) {
  accessSync(file, constants.X_OK);
  for (let p = file; ; p = dirname(p)) {
    const stat = statSync(p);
    if (
      (p === file ? !stat.isFile() : !stat.isDirectory()) ||
      stat.uid !== 0 ||
      (stat.mode & 0o022) !== 0
    )
      return false;
    if (p === dirname(p)) return true;
  }
}

function mutableInputs(argv: readonly string[], cwd: string): MutableInput[] {
  const files = new Map<string, MutableInput>();
  function inspect(value: string) {
    if (!value) return;
    const file = resolve(cwd, value);
    if (files.has(file)) return;
    try {
      const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
      if (!stat) return;
      files.set(file, {
        path: realpathSync(file),
        dev: String(stat.dev),
        ino: String(stat.ino),
        size: String(stat.size),
        mtime: String(stat.mtimeNs),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENAMETOOLONG") return;
      if (code !== "EACCES") throw error;
      // 読めない入力も承認対象に残し、再照合時の可視性の変化を検出する。
      files.set(file, { path: file, unavailable: "EACCES" });
    }
  }
  for (const arg of argv.slice(1)) {
    const eq = arg.indexOf("=");
    if (eq > 0 && (arg.startsWith("-") || /^[\w.-]+$/.test(arg.slice(0, eq)))) {
      inspect(arg.slice(eq + 1));
      if (arg.startsWith("-")) continue;
    }
    // '=' 自体がファイル名の一部の場合も従来通り照合する。
    inspect(arg);
  }
  return [...files.values()];
}

// 読み切って子プロセスの出力詰まりを防ぐ。切り詰めで欠けた資格情報も境界で伏せる。
async function readOutput(stream: Readable, privateDir: string) {
  const head = Buffer.alloc(4096);
  // 境界をまたぐキーを検出するための直前の文脈。要約には出さない。
  const tailLength = 12288;
  const tail = Buffer.alloc(tailLength + 256);
  let size = 0,
    next = 0;
  try {
    for await (const chunk of stream) {
      const b: Buffer = chunk;
      const offset = size < head.length ? b.copy(head, size) : 0;
      size += b.length;
      if (b.length - offset >= tail.length) {
        b.copy(tail, 0, b.length - tail.length);
        next = 0;
      } else {
        const copied = b.copy(tail, next, offset);
        if (copied < b.length - offset) b.copy(tail, 0, offset + copied);
        next = (next + b.length - offset) % tail.length;
      }
    }
  } catch (error) {
    // 終了猶予を過ぎてパイプを閉じた場合も、受け取った分は同じ規則で伏せ字にする。
    if (!stream.destroyed) throw error;
  }
  const clean = (text: string) =>
    cleanToolOutput(text.replaceAll(privateDir, "[REDACTED]"))
      .replace(/[\p{Cf}\t]/gu, " ")
      .replace(
        /(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|xapp-|AKIA|ASIA|AIza|glpat-|eyJ)[\w./+=-]+/gi,
        "[REDACTED]",
      );
  if (size <= head.length + tailLength) return clean(Buffer.concat([head, tail], size).toString());
  const ordered =
    size - head.length < tail.length
      ? tail.subarray(0, next)
      : Buffer.concat([tail.subarray(next), tail.subarray(0, next)]);
  const last = ordered.subarray(-tailLength).toString();
  const before = ordered.subarray(0, -tailLength).toString();
  const cutToken =
    /(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|xapp-|AKIA|ASIA|AIza|glpat-|eyJ|npm_|apd_|token|key|password|secret|bearer|authorization|cookie)[^\n]*$/i.test(
      before,
    ) || before.includes(privateDir);
  const suffix = cutToken ? last.replace(/^[^\n]+/u, "[REDACTED]") : last;
  return [clean(head.toString()), clean(suffix)].join("\n…\n");
}

export class PrivilegedCommandService {
  private readonly live = new Map<string, Operation>();
  private readonly owners = new Map<string, string>();
  private readonly broker = new SecretInputBroker();
  private readonly settled = new Set<() => void>();
  private draining = false;
  private closed = false;
  private readonly unsubscribe: () => void;
  constructor(private readonly options: Options) {
    this.unsubscribe = options.queue.onCommitted(({ events }) => {
      if (!this.live.size) return;
      for (const event of events) {
        if (event.eventType === "TurnRequested") {
          this.cancelPendingApprovals(event.payload.turn.threadId);
        }
      }
    });
  }
  get supported() {
    return process.platform === "darwin";
  }
  get activeCount() {
    return this.live.size;
  }
  onSettled(callback: () => void) {
    this.settled.add(callback);
    return () => this.settled.delete(callback);
  }
  private read(id: string) {
    return this.options.db.readPrivilegedCommand(id);
  }
  private active(op: Operation) {
    return this.options.queue.getState().privilegedCommands[op.operationId];
  }
  private key(op: Operation): Identity {
    return { operationId: op.operationId, projectId: op.projectId };
  }
  private checkAccess({ projectId, threadId }: Caller) {
    const state = this.options.queue.getState(),
      thread = state.threads[threadId];
    return (
      projectId !== CHAT_SCOPE &&
      !!thread &&
      thread.projectId === projectId &&
      thread.status !== "archived" &&
      !isHidden(thread) &&
      !isHidden(state.projects[projectId]) &&
      (thread.role === "chat" || thread.role === "worker") &&
      !thread.readOnly &&
      thread.routing?.slot !== "review" &&
      thread.routing?.slot !== "explore" &&
      resolveThreadTrustLevel(state, threadId) === "trusted"
    );
  }
  private check(op: Operation, caller: Caller) {
    if (op.closing || ((this.draining || this.closed) && op.phase !== "submitting"))
      throw new Error("daemon_draining");
    if (
      this.options.isSafeMode() ||
      !op.granted() ||
      op.authorized?.() === false ||
      !this.checkAccess(caller)
    )
      throw new Error("forbidden");
  }
  private inspect(op: Operation, argv: readonly string[], dir?: string) {
    const root = op.root();
    if (
      !root ||
      !isValidPrivilegedArgv(argv) ||
      (dir !== undefined && (!dir || dir.length > 4096 || /[\p{Cc}\p{Cs}]/u.test(dir)))
    )
      throw new Error("invalid_input");
    const base = realpathSync(root),
      cwd = realpathSync(resolve(base, dir ?? "."));
    if (
      !statSync(cwd).isDirectory() ||
      !isWithinDirectory(cwd, base) ||
      overlapsDaemonSecrets(cwd, realpathSync(this.options.dataDir))
    )
      throw new Error("forbidden");
    const file = realpathSync(argv[0] ?? "");
    const args = [file, ...argv.slice(1)];
    if (!isValidPrivilegedArgv(args) || !(this.options.verifyExecutable ?? verifyExecutable)(file))
      throw new Error("forbidden");
    return { argv: args, cwd, mutableInputs: mutableInputs(args, cwd) };
  }
  private recheck(op: Operation, item: PrivilegedCommandSummary) {
    this.check(op, item);
    const current = this.inspect(op, item.argv, item.cwd);
    if (
      current.cwd !== item.cwd ||
      current.argv[0] !== item.argv[0] ||
      JSON.stringify(current.mutableInputs) !== JSON.stringify(item.mutableInputs)
    )
      throw new Error("mutable_input_changed");
  }

  async request(
    caller: Caller,
    args: Record<string, unknown>,
    root: Operation["root"],
    granted: () => boolean,
  ) {
    if (this.options.isSafeMode()) return failure("forbidden");
    if (!this.supported) return failure("unsupported");
    if (
      !isValidPrivilegedArgv(args.argv) ||
      !isValidPrivilegedReason(args.reason) ||
      (args.cwd !== undefined && typeof args.cwd !== "string") ||
      Object.keys(args).some((k) => !["argv", "reason", "cwd"].includes(k))
    )
      return failure("invalid_input");
    const operationId = randomUUID();
    const op: Operation = { operationId, projectId: caller.projectId, root, granted };
    try {
      this.check(op, caller);
      const request = { ...this.inspect(op, args.argv, args.cwd), reason: args.reason };
      const requestDigest = await privilegedRequestDigest(request);
      this.check(op, caller);
      this.live.set(operationId, op);
      const result = await this.options.queue.enqueue({
        command: {
          type: "RequestPrivilegedCommand",
          threadId: caller.threadId,
          projectId: caller.projectId,
          operationId,
          hostId: this.options.hostId,
          ...request,
          requestDigest,
        },
        source: "runtime",
        beforeCommitHook: () => this.check(op, caller),
      });
      const item = result.state.privilegedCommands[operationId];
      if (!item || result.duplicate) throw new Error("invalid_input");
      op.timer = setTimeout(
        () => void this.cancel(op, "expired"),
        Math.max(0, item.approvalExpiresAt - Date.now()),
      );
      op.timer.unref();
      return { operationId, status: item.status };
    } catch (error) {
      if (this.live.has(op.operationId) && this.active(op)) await this.cancel(op, "cancelled");
      else this.release(op);
      return failure(errorCode(error, "invalid_input"));
    }
  }

  async getResult({
    threadId,
    projectId,
    operationId,
    waitMs = 0,
  }: Caller & { operationId: string; waitMs?: number }) {
    if (!this.supported) return failure("unsupported");
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 8000) return failure("invalid_input");
    const read = () => {
      if (this.closed || !this.checkAccess({ threadId, projectId })) return;
      const item = this.read(operationId);
      if (item?.threadId === threadId && item.projectId === projectId) return item;
    };
    const item = read();
    if (!item) return failure("forbidden");
    if (waitMs && this.live.has(operationId)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.settled.delete(onChange);
          resolve();
        };
        const onChange = () => {
          if (!this.live.has(operationId)) done();
        };
        const timer = setTimeout(done, waitMs);
        this.settled.add(onChange);
      });
    }
    return read() ?? failure("forbidden");
  }

  private view(op: Operation): PrivilegedSessionView | undefined {
    const item = this.active(op);
    if (!item) return;
    return {
      ...item,
      ...(op.phase ? { phase: op.phase } : {}),
      ...(op.expiresAt ? { expiresAt: op.expiresAt } : {}),
    };
  }
  private notify(op: Operation) {
    const session = this.view(op);
    if (session && op.owner && op.authorized?.()) {
      try {
        this.options.notify?.(op.owner, session);
      } catch {
        /* 配信失敗時は resume で再取得する。 */
      }
    }
  }
  private release(op: Operation) {
    clearTimeout(op.timer);
    this.broker.close(op.operationId);
    op.askpass?.dispose();
    this.live.delete(op.operationId);
    if (!this.closed && op.owner && op.authorized?.()) {
      this.owners.set(op.operationId, op.owner);
      if (this.owners.size > 256) this.owners.delete(this.owners.keys().next().value ?? "");
    }
    for (const fn of this.settled) fn();
  }

  async handle(
    owner: string,
    action: PrivilegedRequestAction,
    authorized: () => boolean,
  ): Promise<PrivilegedResult> {
    if (!this.supported) return failure("unsupported");
    if (
      !isPrivilegedRequestAction(action) ||
      action.hostId !== this.options.hostId ||
      !authorized() ||
      this.closed
    )
      return failure("forbidden");
    if (action.kind === "resume") {
      const id =
        action.operationId ?? [...this.live.values()].find((op) => op.owner === owner)?.operationId;
      if (!id) return { ok: true };
      const op = this.live.get(id);
      if ((op?.owner ?? this.owners.get(id)) !== owner) return failure("forbidden");
      const session = op ? this.view(op) : this.read(id);
      return session ? { ok: true, session } : failure("forbidden");
    }
    const op = this.live.get(action.operationId);
    const item = op && this.active(op);
    if (!op || !item || op.closing || (op.owner && op.owner !== owner))
      return failure(action.kind === "submit" ? "input_unavailable" : "forbidden");
    if (action.kind === "cancel")
      return (await this.cancel(op, "cancelled")) ? { ok: true } : failure("input_unavailable");
    if (this.draining) return failure("daemon_draining");
    if (action.kind === "submit") {
      if (!op.owner || op.phase !== "awaiting_secret" || op.expiresAt !== action.expiresAt)
        return failure("input_unavailable");
      const error = await this.broker.submit(
        {
          purpose: "privileged_command",
          hostId: item.hostId,
          sessionId: item.operationId,
          owner,
          requestDigest: item.requestDigest,
          expiresAt: action.expiresAt,
        },
        action.input,
      );
      return error ? failure(error) : { ok: true };
    }
    if (
      op.owner ||
      action.requestDigest !== item.requestDigest ||
      item.status !== "awaiting_approval"
    )
      return failure("forbidden");
    op.owner = owner;
    op.authorized = authorized;
    try {
      const result = await this.options.queue.enqueue({
        source: "runtime",
        command: {
          type: "ResolvePrivilegedCommand",
          ...this.key(op),
          requestDigest: item.requestDigest,
          decision: action.kind === "approve" ? "approved" : "denied",
        },
        beforeCommitHook: () => this.check(op, item),
      });
      if (
        result.duplicate ||
        !result.events.some((e) => e.eventType === "PrivilegedCommandResolved")
      )
        throw new Error("forbidden");
      clearTimeout(op.timer);
      if (action.kind === "deny") {
        this.release(op);
        return { ok: true };
      }
      return await this.start(op, item);
    } catch (error) {
      const code = errorCode(error, "forbidden");
      const current = this.active(op);
      if (!current) this.release(op);
      else if (current.status === "awaiting_approval") {
        delete op.owner;
        delete op.authorized;
      } else if (!op.spawned) await this.interrupt(op, code, "not_started");
      return failure(code);
    }
  }

  private async start(op: Operation, item: PrivilegedCommandSummary): Promise<PrivilegedResult> {
    try {
      this.recheck(op, item);
      const helper = await prepareAskpass(
        () => this.awaitSecret(op, item),
        () => void this.cancel(op, "askpass_protocol_error"),
      );
      if (op.closing || !this.active(op)) {
        helper.dispose();
        return failure("cancelled");
      }
      op.askpass = helper;
      this.recheck(op, item);
      const result = await this.options.queue.enqueue({
        source: "runtime",
        commandId: `privileged-start:${op.operationId}`,
        command: { type: "StartPrivilegedCommand", ...this.key(op) },
        beforeCommitHook: () => this.recheck(op, item),
      });
      if (
        result.duplicate !== false ||
        !result.events.some(
          (e) =>
            e.eventType === "PrivilegedCommandStarted" &&
            e.payload.command.operationId === op.operationId,
        ) ||
        this.active(op)?.status !== "started"
      )
        throw new Error("spawn_failed");
      this.recheck(op, item);
      const proc = (this.options.spawn ?? spawnWithShim)({
        command: this.options.sudoPath ?? "/usr/bin/sudo",
        args: ["-k", "-A", "--", ...item.argv],
        cwd: item.cwd,
        threadId: item.threadId,
        stdinMode: "ignore",
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C", SUDO_ASKPASS: helper.wrapper },
      });
      op.spawned = true;
      op.phase = "starting";
      helper.bind(proc);
      void this.wait(op, proc, helper);
      this.notify(op);
      return { ok: true };
    } catch (error) {
      const code = errorCode(error, "spawn_failed");
      if (!op.spawned && !op.closing) await this.interrupt(op, code, "not_started");
      return failure(code);
    }
  }

  private awaitSecret(op: Operation, item: PrivilegedCommandSummary) {
    if (op.phase !== "starting" || !op.owner || !op.authorized?.() || op.closing || this.draining) {
      void this.cancel(op, "cancelled");
      return;
    }
    op.authenticated = true;
    op.phase = "awaiting_secret";
    const timeout = this.options.deadlines?.secret ?? 120000;
    op.expiresAt = Date.now() + timeout;
    op.timer = setTimeout(() => void this.cancel(op, "expired"), timeout);
    this.broker.open(
      {
        purpose: "privileged_command",
        sessionId: item.operationId,
        hostId: item.hostId,
        requestDigest: item.requestDigest,
        owner: op.owner,
        expiresAt: op.expiresAt,
      },
      async (bytes) => {
        if (!op.askpass || op.phase !== "awaiting_secret") throw new Error("input_unavailable");
        try {
          this.recheck(op, item);
        } catch {
          void this.cancel(op, "cancelled");
          throw new Error("input_unavailable");
        }
        clearTimeout(op.timer);
        delete op.expiresAt;
        op.phase = "submitting";
        this.notify(op);
        try {
          await op.askpass.send(bytes, () => this.recheck(op, item));
        } catch {
          op.submissionFailed = true;
          op.askpass.close();
          throw new Error("input_unavailable");
        }
        if (this.live.has(op.operationId) && !op.closing) {
          op.phase = "running";
          this.notify(op);
        }
      },
    );
    this.notify(op);
  }

  private async wait(op: Operation, proc: ShimmedProcess<null>, helper: PrivilegedAskpass) {
    try {
      const { stdout: out, stderr: err } = proc.child;
      const collected = Promise.all([
        readOutput(out, dirname(helper.wrapper)).catch(() => ""),
        readOutput(err, dirname(helper.wrapper)).catch(() => ""),
      ]);
      const exit = await proc.exited;
      // 別セッションの子がパイプを継承しても、終了済みの操作を占有させない。
      const timer = setTimeout(() => {
        out.destroy();
        err.destroy();
      }, this.options.deadlines?.output ?? 1500);
      const [stdout, stderr] = await collected.finally(() => clearTimeout(timer));
      if (op.closing) return;
      const noInput =
        op.phase === "awaiting_secret" || (op.phase === "cancelling" && op.authenticated);
      const retried = exit.code !== 0 && helper.retried();
      // 未認証の接続だけでは NOPASSWD で実行中だった可能性を排除できない。
      const unverified =
        op.cancelled === "askpass_protocol_error" &&
        !op.authenticated &&
        !retried &&
        exit.code !== 0;
      if (exit.code === null || op.submissionFailed || unverified) {
        await this.interrupt(
          op,
          op.submissionFailed || unverified ? "askpass_protocol_error" : "interrupted",
          "unknown",
        );
        return;
      }
      // トークン撤去後に初回の helper が到着すると、再試行と同じ印が残る。
      const cancelledBeforeRead = !op.authenticated && retried;
      if (
        (noInput || cancelledBeforeRead) &&
        exit.code !== 0 &&
        op.cancelled &&
        op.cancelled !== "askpass_protocol_error"
      ) {
        await this.notRun(op, op.cancelled);
        return;
      }
      const failure =
        exit.code === 0
          ? undefined
          : retried
            ? "authentication_failed"
            : noInput
              ? "askpass_protocol_error"
              : undefined;
      await this.terminal(
        op,
        {
          type: "FinishPrivilegedCommand",
          ...this.key(op),
          exitCode: exit.code,
          ...(failure ? { failure } : {}),
        },
        EventSink.outputHook(this.options.db, op.operationId, stdout, stderr),
      );
    } catch {
      if (!op.closing) await this.interrupt(op, "interrupted", "unknown");
    }
  }

  private async terminal(op: Operation, command: PrivilegedCommand, hook?: () => void) {
    if (op.closing) return;
    op.closing = true;
    try {
      await this.options.queue.enqueue({
        source: "runtime",
        command,
        ...(hook ? { beforeCommitHook: hook } : {}),
      });
    } catch {
      // 通知例外ならすでに終端。出力保存のロールバック時だけ中断を記録する。
      if (command.type === "FinishPrivilegedCommand" && this.active(op)?.status === "started") {
        await this.options.queue
          .enqueue({
            source: "runtime",
            command: {
              type: "InterruptPrivilegedCommand",
              ...this.key(op),
              failure: "interrupted",
              outcome: "unknown",
            },
          })
          .catch(() => undefined);
      }
    } finally {
      this.release(op);
    }
  }
  private interrupt(
    op: Operation,
    failure: PrivilegedCommandFailure,
    outcome: "unknown" | "not_started",
  ) {
    return this.terminal(op, {
      type: "InterruptPrivilegedCommand",
      ...this.key(op),
      failure,
      outcome,
    });
  }
  private notRun(op: Operation, why: "expired" | "cancelled") {
    return this.terminal(
      op,
      why === "expired"
        ? {
            type: "ExpirePrivilegedCommand",
            ...this.key(op),
            stage: op.spawned ? "secret" : "approval",
            reason: "timeout",
          }
        : { type: "CancelPrivilegedCommand", ...this.key(op) },
    );
  }
  private async cancel(op: Operation, why: NonNullable<Operation["cancelled"]>) {
    if (op.closing || op.phase === "submitting" || op.phase === "running") return false;
    if (op.phase === "cancelling") return true;
    if (!op.spawned) {
      await this.notRun(op, why === "expired" ? "expired" : "cancelled");
      return true;
    }
    clearTimeout(op.timer);
    this.broker.close(op.operationId);
    op.cancelled = why;
    op.phase = "cancelling";
    delete op.expiresAt;
    op.askpass?.close();
    op.timer = setTimeout(
      () => void op.askpass?.killHungHelper(),
      this.options.deadlines?.cancelling ?? 5000,
    );
    this.notify(op);
    return true;
  }
  cancelPendingApprovals(threadId: string, staleOnly = false) {
    for (const op of this.live.values()) {
      const item = this.active(op);
      if (
        item?.threadId === threadId &&
        item.status === "awaiting_approval" &&
        (!staleOnly || !op.granted())
      )
        void this.cancel(op, "cancelled");
    }
  }
  revoke(owner: string) {
    this.checkOwners((candidate) => candidate !== owner);
  }
  checkOwners(valid: (owner: string) => boolean) {
    for (const [id, owner] of this.owners) if (!valid(owner)) this.owners.delete(id);
    for (const op of this.live.values())
      if (op.owner && !valid(op.owner)) {
        op.authorized = () => false;
        void this.cancel(op, "cancelled");
      }
  }
  async beginDrain() {
    this.draining = true;
    await Promise.all([...this.live.values()].map((op) => this.cancel(op, "cancelled")));
  }
  cancelDrain() {
    if (!this.closed) this.draining = false;
  }
  async forceDrain() {
    await this.beginDrain();
    await Promise.all(
      [...this.live.values()].map((op) =>
        this.interrupt(op, "interrupted", op.spawned ? "unknown" : "not_started"),
      ),
    );
  }
  async shutdown(crash = false) {
    this.closed = true;
    this.unsubscribe();
    if (crash) {
      for (const op of this.live.values()) {
        op.closing = true;
        this.release(op);
      }
    } else {
      await this.beginDrain();
      if (this.live.size) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.settled.delete(onChange);
            resolve();
          };
          const onChange = () => {
            if (!this.live.size) done();
          };
          const timer = setTimeout(done, this.options.deadlines?.shutdown ?? 5000);
          this.settled.add(onChange);
        });
        // 送信開始後はプロセスに触れず、未確定の結果だけを記録する。
        if (this.live.size) await this.forceDrain();
      }
    }
    this.broker.closeAll();
    this.owners.clear();
  }
}
