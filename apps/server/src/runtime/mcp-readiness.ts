import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import type {
  AntigravityMcpSourceServer,
  McpReadiness,
  McpServerReadiness,
  ResolveMcpReadiness,
} from "@anyprojects/contracts";

export interface Target {
  server: AntigravityMcpSourceServer;
  address: unknown;
  path?: string | undefined;
  pathExt?: string | undefined;
}
async function executable(
  command: string,
  cwd: string,
  signal: AbortSignal,
  path = process.env.PATH,
  pathExt = process.env.PATHEXT,
) {
  const paths = /[/\\]/.test(command) ? [cwd] : (path ?? "").split(delimiter);
  const extensions =
    process.platform === "win32" ? ["", ...(pathExt ?? ".EXE;.CMD;.BAT").split(";")] : [""];
  for (const dir of paths) {
    for (const ext of extensions) {
      if (signal.aborted) return false;
      const file = resolve(cwd, dir, command + ext);
      try {
        await access(file, constants.X_OK);
        if ((await stat(file)).isFile()) return true;
      } catch {
        /* 次の PATH を調べる */
      }
    }
  }
  return false;
}

async function probe(
  { server, address, path, pathExt }: Target,
  cwd: string,
  signal: AbortSignal,
): Promise<McpServerReadiness> {
  const { name, transport } = server;
  const result = { name, transport };
  if (server.disabled) return { ...result, state: "admin_disabled" };
  if (transport === "stdio") {
    return typeof address === "string" &&
      address &&
      (await executable(address, cwd, signal, path, pathExt))
      ? { ...result, state: "unknown" }
      : { ...result, state: "startup_error", detailCode: "executable_unavailable" };
  }
  if (transport === "unknown") return { ...result, state: "unknown" };
  const url = typeof address === "string" ? URL.parse(address) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
    return { ...result, state: "startup_error", detailCode: "invalid_endpoint" };
  try {
    const response = await fetch(url, { method: "HEAD", redirect: "manual", signal });
    void response.body?.cancel().catch(() => undefined);
    // HEAD の許可や認証成功は不要。リダイレクト先には接続しない。
    if (response.status < 500) return { ...result, state: "ready" };
  } catch {
    /* 接続先や例外は公開しない */
  }
  return { ...result, state: "startup_error", detailCode: "unreachable" };
}

type Choice = ResolveMcpReadiness["action"];
export type Publish = (frame: McpReadiness, choose?: (action: Choice) => void) => void;
export async function waitForMcp(
  targets: readonly Target[],
  cwd: string,
  threadId: string,
  turnId: string,
  unattended: boolean,
  cancel: AbortSignal,
  publish: Publish,
  timeoutMs = 5000,
) {
  let attempt = 0;
  let startedAt = Date.now();
  let servers: McpServerReadiness[] = [];
  function send(phase: McpReadiness["phase"], choose?: (action: Choice) => void) {
    publish(
      {
        t: "mcpReadiness",
        attempt,
        threadId,
        turnId,
        phase,
        startedAt,
        timeoutMs,
        servers: [...servers],
        canContinue: !!choose,
        canRetry: !!choose,
      },
      choose,
    );
  }
  try {
    while (!cancel.aborted) {
      attempt++;
      startedAt = Date.now();
      const current: McpServerReadiness[] = targets.map(
        ({ server: { name, transport, disabled } }) => ({
          name,
          transport,
          state: disabled ? "admin_disabled" : "preparing",
        }),
      );
      servers = current;
      send("preparing");
      const signal = AbortSignal.any([cancel, AbortSignal.timeout(timeoutMs)]);
      const tasks = targets.map(async (target, i) => {
        const status = await probe(target, cwd, signal);
        if (signal.aborted) return;
        current[i] = status;
        if (targets.length <= 16) send("preparing");
      });
      await Promise.race([
        Promise.all(tasks),
        new Promise<void>((done) => {
          if (signal.aborted) done();
          else signal.addEventListener("abort", () => done(), { once: true });
        }),
      ]);
      if (cancel.aborted) return;
      servers = current.map((s) =>
        s.state === "preparing" ? { ...s, state: "unknown", detailCode: "timeout" } : s,
      );
      if (!servers.some((s) => s.state === "startup_error" || s.detailCode === "timeout")) {
        send("ready");
        return;
      }
      if (unattended) {
        console.warn("MCP startup incomplete, continuing with available tools");
        send("timed_out");
        return;
      }
      const choice = await new Promise<Choice>((done) => {
        const abort = () => done("continue");
        cancel.addEventListener("abort", abort, { once: true });
        send("timed_out", (action) => {
          cancel.removeEventListener("abort", abort);
          done(action);
        });
      });
      if (choice === "continue") return;
    }
  } finally {
    send("cleared");
  }
}
