import { spawn } from "node:child_process";
import type { EngineCaps, EngineId } from "@anyprojects/contracts";
import { deriveEngineCaps } from "./caps.js";
import {
  type EngineSpawnSpec,
  getDefaultEngineSpawnSpec,
  resolveEngineSpawnSpec,
} from "./specs.js";
import {
  attachNdjsonLineSplitter,
  classifyAcpStdoutLine,
  DEFAULT_MAX_NDJSON_LINE_LENGTH,
  DiagnosticRingBuffer,
  type ExtNotification,
} from "./transport-filter.js";

export interface EngineProbeReport {
  readonly engine: EngineId;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly command: string;
  readonly args: readonly string[];
  readonly caps?: EngineCaps;
  readonly preInitVendorNotifications: readonly string[];
  readonly nonJsonLineCount: number;
  readonly rawInitializeResult?: Record<string, unknown>;
  readonly error?: string;
}

export async function probeEngineInitialize(
  engine: EngineId,
  options?: {
    readonly spec?: EngineSpawnSpec;
    readonly timeoutMs?: number;
    readonly maxStdoutLineLength?: number;
  },
): Promise<EngineProbeReport> {
  const spec = options?.spec
    ? resolveEngineSpawnSpec(options.spec)
    : getDefaultEngineSpawnSpec(engine);
  const timeoutMs = options?.timeoutMs ?? 8000;
  const maxStdoutLineLength = options?.maxStdoutLineLength ?? DEFAULT_MAX_NDJSON_LINE_LENGTH;
  const startedAt = Date.now();
  const nonJsonDiagnostics = new DiagnosticRingBuffer(32);
  const preInitNotifications: ExtNotification[] = [];

  return new Promise<EngineProbeReport>((resolveReport) => {
    let settled = false;
    let nonJsonLineCount = 0;

    const child = spawn(spec.command, [...spec.args], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...spec.env },
    });

    const stderrChunks: string[] = [];
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrChunks.length < 16) {
        stderrChunks.push(chunk);
      }
    });

    let detachStdout: (() => void) | undefined;

    const finish = (report: EngineProbeReport): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      detachStdout?.();
      detachStdout = undefined;
      if (!child.killed) {
        child.kill("SIGTERM");
      }
      resolveReport(report);
    };

    const timer = setTimeout(() => {
      finish({
        engine,
        ok: false,
        durationMs: Date.now() - startedAt,
        command: spec.command,
        args: spec.args,
        preInitVendorNotifications: preInitNotifications.map((n) => n.method),
        nonJsonLineCount,
        error: `Timed out after ${timeoutMs}ms. stderr=${stderrChunks.join("").slice(0, 300)}`,
      });
    }, timeoutMs);

    child.on("error", (err) => {
      finish({
        engine,
        ok: false,
        durationMs: Date.now() - startedAt,
        command: spec.command,
        args: spec.args,
        preInitVendorNotifications: preInitNotifications.map((n) => n.method),
        nonJsonLineCount,
        error: `Spawn error: ${err.message}`,
      });
    });

    detachStdout = attachNdjsonLineSplitter(
      child.stdout,
      (line) => {
        const classified = classifyAcpStdoutLine(engine, line);
        switch (classified.kind) {
          case "empty":
            return;
          case "non_json":
            nonJsonLineCount += 1;
            nonJsonDiagnostics.push(classified.rawLine);
            return;
          case "ext_notification":
            preInitNotifications.push(classified.notification);
            return;
          case "ext_request":
            child.stdin.write(`${JSON.stringify(classified.reply)}\n`);
            return;
          case "acp_message": {
            const msg = classified.message;
            if (msg["id"] === 1) {
              if (typeof msg["error"] === "object" && msg["error"] !== null) {
                finish({
                  engine,
                  ok: false,
                  durationMs: Date.now() - startedAt,
                  command: spec.command,
                  args: spec.args,
                  preInitVendorNotifications: preInitNotifications.map((n) => n.method),
                  nonJsonLineCount,
                  error: `JSON-RPC error: ${JSON.stringify(msg["error"])}`,
                });
                return;
              }
              const resultObj =
                typeof msg["result"] === "object" && msg["result"] !== null
                  ? (msg["result"] as Record<string, unknown>)
                  : {};
              const caps = deriveEngineCaps(engine, resultObj);
              finish({
                engine,
                ok: true,
                durationMs: Date.now() - startedAt,
                command: spec.command,
                args: spec.args,
                caps,
                preInitVendorNotifications: preInitNotifications.map((n) => n.method),
                nonJsonLineCount,
                rawInitializeResult: resultObj,
              });
            }
            return;
          }
        }
      },
      {
        maxLineLength: maxStdoutLineLength,
        onOversizedLine: (observedLength) => {
          nonJsonLineCount += 1;
          nonJsonDiagnostics.push(`[oversized stdout line: ${String(observedLength)}]`);
          finish({
            engine,
            ok: false,
            durationMs: Date.now() - startedAt,
            command: spec.command,
            args: spec.args,
            preInitVendorNotifications: preInitNotifications.map((n) => n.method),
            nonJsonLineCount,
            error: `ACP stdout line exceeded maximum length (${String(observedLength)} > ${String(maxStdoutLineLength)})`,
          });
        },
      },
    );

    child.on("exit", (code, signal) => {
      if (!settled) {
        finish({
          engine,
          ok: false,
          durationMs: Date.now() - startedAt,
          command: spec.command,
          args: spec.args,
          preInitVendorNotifications: preInitNotifications.map((n) => n.method),
          nonJsonLineCount,
          error: `Exited before initialize reply (code=${String(code)}, signal=${String(signal)}). stderr=${stderrChunks.join("").slice(0, 300)}`,
        });
      }
    });

    const initializeRequest = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: {
          name: "anyprojects",
          version: "0.1.1",
        },
      },
    };
    child.stdin.write(`${JSON.stringify(initializeRequest)}\n`);
  });
}
