import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientFrame, EngineId, ServerFrame } from "@anyprojects/contracts";
import { WebSocket } from "ws";
import { startAnyProjectsServer } from "../src/server.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

class LiveWsClient {
  readonly ws: WebSocket;
  readonly frames: ServerFrame[] = [];
  private readonly waiters: Array<() => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8")) as ServerFrame;
      this.frames.push(parsed);
      while (this.waiters.length > 0) {
        this.waiters.shift()?.();
      }
    });
  }

  static async connect(url: string): Promise<LiveWsClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new LiveWsClient(ws);
  }

  send(frame: ClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  async waitFor(
    predicate: (frame: ServerFrame, all: readonly ServerFrame[]) => boolean,
    timeoutMs = 120_000,
  ): Promise<ServerFrame> {
    for (const frame of this.frames) {
      if (predicate(frame, this.frames)) {
        return frame;
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve, reject) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for WS frame (last 5 frames: ${JSON.stringify(this.frames.slice(-5))})`,
            ),
          );
        }, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      for (const frame of this.frames) {
        if (predicate(frame, this.frames)) {
          return frame;
        }
      }
    }
    throw new Error("Timed out waiting for WS frame");
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

interface EngineRunReport {
  readonly engine: EngineId;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly text?: string;
  readonly streamFrameCount?: number;
  readonly checkpointSha?: string;
  readonly errorKind?: string | null;
  readonly errorDetail?: string | null;
}

async function runSingleEngine(params: {
  readonly client: LiveWsClient;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly engine: EngineId;
  readonly repoPath: string;
}): Promise<EngineRunReport> {
  const { client, projectId, threadId, turnId, userMessageId, engine, repoPath } = params;
  const startMs = Date.now();
  const startIndex = client.frames.length;

  console.log(`[live-4engine] Sending minimal prompt to ${engine}...`);
  client.send({
    t: "command",
    commandId: `cmd-prompt-${engine}`,
    payload: {
      type: "SendPrompt",
      projectId,
      threadId,
      turnId,
      userMessageId,
      text: "Reply with exactly OK",
    },
  });

  try {
    await client.waitFor(
      (f) =>
        f.t === "delta" &&
        f.ops.some(
          (op) =>
            op.op === "turn.upserted" &&
            op.turn.id === turnId &&
            (op.turn.status === "completed" ||
              op.turn.status === "failed" ||
              op.turn.status === "interrupted"),
        ),
      120_000,
    );
  } catch (err) {
    return {
      engine,
      ok: false,
      durationMs: Date.now() - startMs,
      errorKind: "TimeoutError",
      errorDetail: err instanceof Error ? err.message : String(err),
    };
  }

  const slice = client.frames.slice(startIndex);
  let turnStatus: string | undefined;
  let errorKind: string | null = null;
  let errorDetail: string | null = null;
  let assistantMid = "";
  let startedIdx = -1;
  let completedIdx = -1;
  let completedLen = -1;

  slice.forEach((f, idx) => {
    if (f.t === "delta") {
      for (const op of f.ops) {
        if (op.op === "turn.upserted" && op.turn.id === turnId) {
          turnStatus = op.turn.status;
          errorKind = op.turn.errorKind;
          errorDetail = op.turn.errorDetail;
        }
        if (
          op.op === "message.started" &&
          op.item.turnId === turnId &&
          op.item.role === "assistant"
        ) {
          assistantMid = op.item.id;
          startedIdx = idx;
        }
        if (op.op === "message.completed" && op.id === assistantMid) {
          completedIdx = idx;
          completedLen = op.len;
        }
      }
    }
  });

  if (turnStatus !== "completed") {
    return {
      engine,
      ok: false,
      durationMs: Date.now() - startMs,
      errorKind: errorKind ?? String(turnStatus),
      errorDetail: errorDetail ?? "Turn did not complete",
    };
  }

  let streamedText = "";
  let streamFrameCount = 0;
  let firstStreamIdx = -1;
  let lastStreamIdx = -1;

  slice.forEach((f, idx) => {
    if (f.t === "stream" && f.mid === assistantMid) {
      if (firstStreamIdx === -1) {
        firstStreamIdx = idx;
      }
      lastStreamIdx = idx;
      streamFrameCount += 1;
      assert(
        f.off === streamedText.length,
        `${engine} stream offset mismatch: got ${f.off}, expected ${streamedText.length}`,
      );
      streamedText += f.text;
    }
  });

  assert(assistantMid.length > 0, `${engine} missing assistant message.started`);
  assert(streamFrameCount > 0, `${engine} emitted 0 stream frames`);
  assert(firstStreamIdx > startedIdx, `${engine} violated I1`);
  assert(lastStreamIdx < completedIdx, `${engine} violated I3`);
  assert(streamedText.length === completedLen, `${engine} violated I5`);

  const checkpointRef = `refs/anyprojects/checkpoints/${threadId}/${turnId}`;
  const checkpointSha = execFileSync(
    "git",
    ["-C", repoPath, "rev-parse", "--verify", checkpointRef],
    { encoding: "utf8" },
  ).trim();
  assert(/^[0-9a-f]{40}$/.test(checkpointSha), `${engine} checkpoint missing: ${checkpointRef}`);

  return {
    engine,
    ok: true,
    durationMs: Date.now() - startMs,
    text: streamedText.trim(),
    streamFrameCount,
    checkpointSha: checkpointSha.slice(0, 8),
  };
}

async function main(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), "anyprojects-live-4engine-"));
  const repoPath = join(workDir, "repo");
  const dataDir = join(workDir, "data");
  const engines: readonly EngineId[] = ["claude", "codex", "antigravity", "grok"];

  try {
    execFileSync("git", ["init", "-b", "main", repoPath]);
    execFileSync("git", ["-C", repoPath, "config", "user.name", "AnyProjects 4-Engine E2E"]);
    execFileSync("git", ["-C", repoPath, "config", "user.email", "e2e@anyprojects.local"]);
    writeFileSync(join(repoPath, "README.md"), "# Live 4-Engine Smoke Test\n");
    execFileSync("git", ["-C", repoPath, "add", "."]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "initial"]);

    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      streamFlushIntervalMs: 10,
      promptTimeoutMs: 120_000,
      initTimeoutMs: 45_000,
    });

    const client = await LiveWsClient.connect(server.wsUrl);
    const reports: EngineRunReport[] = [];

    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "live4-create-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-live4",
          repoId: "repo-live4",
          primaryThreadId: "th-claude",
          name: "Live Four Engine Smoke",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "live4-create-proj");

      for (const eng of engines) {
        if (eng === "claude") {
          continue;
        }
        client.send({
          t: "command",
          commandId: `live4-create-${eng}`,
          payload: {
            type: "CreateThread",
            projectId: "proj-live4",
            threadId: `th-${eng}`,
            title: `${eng} Thread`,
            role: "worker",
            preferredEngine: eng,
          },
        });
        await client.waitFor((f) => f.t === "command.ack" && f.commandId === `live4-create-${eng}`);
      }

      client.send({
        t: "subscribe",
        projectId: "proj-live4",
        epoch: server.epoch,
        lastSeq: server.mainDb.readLatestSeq("proj-live4"),
        liveThreads: engines.map((e) => `th-${e}`),
      });

      for (const eng of engines) {
        const report = await runSingleEngine({
          client,
          projectId: "proj-live4",
          threadId: `th-${eng}`,
          turnId: `turn-${eng}-1`,
          userMessageId: `msg-u-${eng}-1`,
          engine: eng,
          repoPath,
        });
        reports.push(report);
        const sess = server.mainDb.getActiveEngineSession(`th-${eng}`);
        if (report.ok) {
          console.log(
            `[live-4engine] PASS ${eng}: text=${JSON.stringify(report.text)} frames=${report.streamFrameCount} cp=${report.checkpointSha} gen=${sess?.generation} cli=${sess?.cliVersion} syncedSeq=${sess?.syncedThroughSeq} (${report.durationMs}ms)`,
          );
        } else {
          console.error(
            `[live-4engine] FAIL ${eng}: kind=${report.errorKind} detail=${report.errorDetail} (${report.durationMs}ms)`,
          );
        }
      }
    } finally {
      await client.close();
      await server.shutdown();
    }

    const passed = reports.filter((r) => r.ok).length;
    console.log(`[live-4engine] Summary: ${passed}/${reports.length} engines passed.`);
    if (passed < reports.length) {
      process.exitCode = 1;
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[live-4engine] UNEXPECTED FAILURE:", err);
  process.exit(1);
});
