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
    timeoutMs = 90_000,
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

async function runLiveTurn(params: {
  readonly client: LiveWsClient;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly engine: EngineId;
  readonly repoPath: string;
}): Promise<{
  readonly assistantMid: string;
  readonly text: string;
  readonly streamFrameCount: number;
  readonly checkpointSha: string;
}> {
  const { client, projectId, threadId, turnId, userMessageId, engine, repoPath } = params;
  const startIndex = client.frames.length;

  console.log(`[live-e2e] Sending prompt to ${engine} (thread=${threadId}, turn=${turnId})...`);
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

  await client.waitFor(
    (f) =>
      f.t === "delta" &&
      f.ops.some(
        (op) =>
          op.op === "turn.upserted" &&
          op.turn.id === turnId &&
          (op.turn.status === "completed" || op.turn.status === "failed"),
      ),
    90_000,
  );

  const slice = client.frames.slice(startIndex);
  let turnStatus: string | undefined;
  let turnError: string | null = null;
  let assistantMid = "";
  let startedIdx = -1;
  let completedIdx = -1;
  let completedLen = -1;

  slice.forEach((f, idx) => {
    if (f.t === "delta") {
      for (const op of f.ops) {
        if (op.op === "turn.upserted" && op.turn.id === turnId) {
          turnStatus = op.turn.status;
          turnError = op.turn.errorDetail;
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

  assert(
    turnStatus === "completed",
    `${engine} turn failed or did not complete (status=${String(turnStatus)}, error=${String(turnError)})`,
  );
  assert(assistantMid.length > 0, `${engine} did not emit assistant message.started`);
  assert(startedIdx > -1 && completedIdx > startedIdx, `${engine} invalid message lifecycle order`);

  let streamedText = "";
  let streamFrameCount = 0;
  let firstStreamIdx = -1;
  let lastStreamIdx = -1;

  slice.forEach((f, idx) => {
    if (f.t === "stream" && f.mid === assistantMid) {
      if (firstStreamIdx === -1) firstStreamIdx = idx;
      lastStreamIdx = idx;
      streamFrameCount += 1;
      assert(
        f.off === streamedText.length,
        `${engine} stream offset mismatch: got ${f.off}, expected ${streamedText.length}`,
      );
      streamedText += f.text;
    }
  });

  assert(streamFrameCount > 0, `${engine} emitted 0 stream frames`);
  assert(
    firstStreamIdx > startedIdx,
    `${engine} violated I1: stream arrived before message.started`,
  );
  assert(
    lastStreamIdx < completedIdx,
    `${engine} violated I3: stream arrived after message.completed`,
  );
  assert(
    streamedText.length === completedLen,
    `${engine} violated I5: streamed length ${streamedText.length} !== completed len ${completedLen}`,
  );
  assert(
    streamedText.trim().toUpperCase().includes("OK"),
    `${engine} unexpected response text: ${JSON.stringify(streamedText)}`,
  );

  const checkpointRef = `refs/anyprojects/checkpoints/${threadId}/${turnId}`;
  const checkpointSha = execFileSync(
    "git",
    ["-C", repoPath, "rev-parse", "--verify", checkpointRef],
    { encoding: "utf8" },
  ).trim();
  assert(
    /^[0-9a-f]{40}$/.test(checkpointSha),
    `${engine} checkpoint ref missing: ${checkpointRef}`,
  );

  console.log(
    `[live-e2e] PASS ${engine}: text=${JSON.stringify(streamedText.trim())}, streamFrames=${streamFrameCount}, checkpoint=${checkpointRef} (${checkpointSha.slice(0, 8)})`,
  );

  return { assistantMid, text: streamedText, streamFrameCount, checkpointSha };
}

async function main(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), "anyprojects-live-e2e-"));
  const repoPath = join(workDir, "repo");
  const dataDir = join(workDir, "data");

  try {
    execFileSync("git", ["init", "-b", "main", repoPath]);
    execFileSync("git", ["-C", repoPath, "config", "user.name", "AnyProjects E2E"]);
    execFileSync("git", ["-C", repoPath, "config", "user.email", "e2e@anyprojects.local"]);
    writeFileSync(join(repoPath, "README.md"), "# Live Dual-Engine E2E\n");
    execFileSync("git", ["-C", repoPath, "add", "."]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "initial"]);

    console.log(`[live-e2e] Starting server #1 (dataDir=${dataDir})...`);
    const server1 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      streamFlushIntervalMs: 10,
      promptTimeoutMs: 90_000,
    });

    const client1 = await LiveWsClient.connect(server1.wsUrl);
    let claudeRes: Awaited<ReturnType<typeof runLiveTurn>>;
    let codexRes: Awaited<ReturnType<typeof runLiveTurn>>;

    try {
      client1.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client1.waitFor((f) => f.t === "snapshot");

      client1.send({
        t: "command",
        commandId: "live-create-proj",
        payload: {
          type: "CreateProject",
          projectId: "proj-live",
          repoId: "repo-live",
          primaryThreadId: "th-claude",
          name: "Live Dual Engine",
          rootPath: repoPath,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client1.waitFor((f) => f.t === "command.ack" && f.commandId === "live-create-proj");

      client1.send({
        t: "command",
        commandId: "live-create-codex",
        payload: {
          type: "CreateThread",
          projectId: "proj-live",
          threadId: "th-codex",
          title: "Codex Thread",
          role: "worker",
          preferredEngine: "codex",
        },
      });
      await client1.waitFor((f) => f.t === "command.ack" && f.commandId === "live-create-codex");

      // Subscribe liveThreads for BOTH Claude and Codex threads
      client1.send({
        t: "subscribe",
        projectId: "proj-live",
        epoch: server1.epoch,
        lastSeq: server1.mainDb.readLatestSeq("proj-live"),
        liveThreads: ["th-claude", "th-codex"],
      });

      claudeRes = await runLiveTurn({
        client: client1,
        projectId: "proj-live",
        threadId: "th-claude",
        turnId: "turn-claude-1",
        userMessageId: "msg-u-claude-1",
        engine: "claude",
        repoPath,
      });

      codexRes = await runLiveTurn({
        client: client1,
        projectId: "proj-live",
        threadId: "th-codex",
        turnId: "turn-codex-1",
        userMessageId: "msg-u-codex-1",
        engine: "codex",
        repoPath,
      });
    } finally {
      await client1.close();
      await server1.shutdown();
    }

    // Restart server #2 on the same dataDir and verify full durable restoration via WS snapshot
    console.log(`[live-e2e] Restarting server #2 to verify durable snapshot restoration...`);
    const server2 = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
    });

    const client2 = await LiveWsClient.connect(server2.wsUrl);
    try {
      client2.send({
        t: "subscribe",
        projectId: "proj-live",
        liveThreads: ["th-claude", "th-codex"],
      });
      const snap = await client2.waitFor((f) => f.t === "snapshot");
      assert(snap.t === "snapshot", "Expected snapshot on reconnect");
      assert(snap.epoch === server2.epoch, "Expected new epoch after restart");
      assert(snap.state.turns["turn-claude-1"]?.status === "completed", "Claude turn not restored");
      assert(snap.state.turns["turn-codex-1"]?.status === "completed", "Codex turn not restored");

      const restoredClaude = snap.state.items[claudeRes.assistantMid];
      const restoredCodex = snap.state.items[codexRes.assistantMid];
      assert(
        restoredClaude?.kind === "message" &&
          restoredClaude.status === "complete" &&
          restoredClaude.text === claudeRes.text,
        "Claude message not restored identically",
      );
      assert(
        restoredCodex?.kind === "message" &&
          restoredCodex.status === "complete" &&
          restoredCodex.text === codexRes.text,
        "Codex message not restored identically",
      );

      console.log(
        `[live-e2e] PASS restart restoration: epoch=${server2.epoch}, seq=${snap.seq}, restored both Claude & Codex turns/messages identically!`,
      );
    } finally {
      await client2.close();
      await server2.shutdown();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[live-e2e] FAILED:", err);
  process.exit(1);
});
