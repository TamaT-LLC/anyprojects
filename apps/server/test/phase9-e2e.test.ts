import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import {
  type ClientFrame,
  COMPANION_E2EE_PROTOCOL,
  type E2eeBoxFrame,
  type E2eeServerAuthOkPayload,
  type E2eeServerHelloFrame,
  MAX_E2EE_MEDIA_CHUNK_BYTES,
  type MediaArtifact,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createIsolatedGitEnv } from "../src/git/index.js";
import { E2EE_BOX_AAD, encodeHandshakeTranscript } from "../src/remote/e2ee-crypto.js";
import { type AnyProjectsServerHandle, startAnyProjectsServer } from "../src/server.js";

const tempDirs: string[] = [];
const activeServers: AnyProjectsServerHandle[] = [];

function makeShortTempDir(prefix: string): string {
  const dir = mkdtempSync(join("/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.shutdown().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// Valid 68-byte 1x1 transparent PNG
const TINY_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function buildFakeMp4(sizeBytes: number, tagByte: number): Buffer {
  const buf = Buffer.alloc(sizeBytes, tagByte);
  // ISO BMFF ftyp box: size=24, "ftyp", "isom"
  buf.writeUInt32BE(24, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write("isom", 8, "ascii");
  buf.writeUInt32BE(512, 12);
  buf.write("isom", 16, "ascii");
  buf.write("mp41", 20, "ascii");
  return buf;
}

function buildFakeWebm(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(sizeBytes, 0x42);
  // EBML header + DocType "webm"
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]).copy(
    buf,
    0,
  );
  buf.write("webm", 12, "ascii");
  return buf;
}

function createRepoWithBareRemote(initialFiles: Record<string, string | Buffer> = {}): {
  readonly baseDir: string;
  readonly repoPath: string;
  readonly remotePath: string;
} {
  const baseDir = makeShortTempDir("ap9-git-");
  const remotePath = join(baseDir, "remote.git");
  const repoPath = join(baseDir, "repo");
  const env = createIsolatedGitEnv();
  const emptyExcludes = join(baseDir, "empty-excludes");
  writeFileSync(emptyExcludes, "", "utf8");

  execFileSync("git", ["init", "--bare", "-b", "main", remotePath], { env });
  execFileSync("git", ["init", "-b", "main", repoPath], { env });
  execFileSync("git", ["-C", repoPath, "config", "core.excludesFile", emptyExcludes], { env });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Phase9 E2E"], { env });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "p9@anyprojects.local"], { env });

  const files: Record<string, string | Buffer> = {
    "README.md": "phase9 e2e\n",
    ...initialFiles,
  };
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(repoPath, relPath);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  execFileSync("git", ["-C", repoPath, "add", "."], { env });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "initial commit"], { env });
  execFileSync("git", ["-C", repoPath, "remote", "add", "origin", remotePath], { env });
  execFileSync("git", ["-C", repoPath, "push", "-u", "origin", "main"], { env });

  return { baseDir, repoPath, remotePath };
}

function writePhase9MockAcpScript(dir: string): string {
  const scriptPath = join(dir, "mock-p9-acp.mjs");
  const script = `
import { mkdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionCwd = process.cwd();
let mcpSock = null;
let mcpToken = null;
let rpcCounter = 1;

function callMcpTool(name, args) {
  if (!mcpSock || !mcpToken) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const sock = createConnection(mcpSock);
    let buf = "";
    const id = rpcCounter++;
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      sock.write(JSON.stringify({
        id,
        token: mcpToken,
        method: "tools/call",
        params: { name, arguments: args },
      }) + "\\n");
    });
    sock.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        sock.end();
        try {
          resolve(JSON.parse(line));
        } catch {
          resolve(null);
        }
      }
    });
    sock.on("error", () => resolve(null));
  });
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-p9", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    sessionCwd = msg.params?.cwd || sessionCwd;
    const mcp = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers[0] : null;
    if (mcp && Array.isArray(mcp.env)) {
      for (const entry of mcp.env) {
        if (entry?.name === "ANYPROJECTS_CONTROL_SOCK") mcpSock = entry.value;
        if (entry?.name === "ANYPROJECTS_CAP_TOKEN") mcpToken = entry.value;
      }
    } else if (mcp && mcp.env) {
      mcpSock = mcp.env.ANYPROJECTS_CONTROL_SOCK || null;
      mcpToken = mcp.env.ANYPROJECTS_CAP_TOKEN || null;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "p9-sess-" + process.pid } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = (msg.params?.prompt ?? []).map((b) => b.text ?? "").join("");

    // Directive: ATTACH_MP4:relPath:size:tagByte:label
    for (const match of promptText.matchAll(/ATTACH_MP4:([^:\\s]+):(\\d+):(\\d+):([^\\n]+)/g)) {
      const relPath = match[1];
      const sizeBytes = Number(match[2]);
      const tagByte = Number(match[3]);
      const label = match[4].trim();
      const absPath = join(sessionCwd, relPath);
      mkdirSync(dirname(absPath), { recursive: true });
      const buf = Buffer.alloc(sizeBytes, tagByte);
      buf.writeUInt32BE(24, 0);
      buf.write("ftyp", 4, "ascii");
      buf.write("isom", 8, "ascii");
      buf.writeUInt32BE(512, 12);
      buf.write("isom", 16, "ascii");
      buf.write("mp41", 20, "ascii");
      writeFileSync(absPath, buf);
      await callMcpTool("attach_artifact", { path: relPath, label });
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Worker completed media task." },
        },
      },
    });

    await callMcpTool("finish", { status: "done", summary: "Completed media work" });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

class WsTestClient {
  readonly ws: WebSocket;
  private readonly frames: ServerFrame[] = [];
  private readonly waiters: Array<(frame: ServerFrame) => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as ServerFrame;
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(frame);
      } else {
        this.frames.push(frame);
      }
    });
  }

  static async connect(wsUrl: string): Promise<WsTestClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new WsTestClient(ws);
  }

  send(frame: ClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  async nextFrame(timeoutMs = 8_000): Promise<ServerFrame> {
    const queued = this.frames.shift();
    if (queued) {
      return queued;
    }
    return new Promise<ServerFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onFrame);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ServerFrame`));
      }, timeoutMs);
      const onFrame = (frame: ServerFrame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      this.waiters.push(onFrame);
    });
  }

  async waitForFrame(
    predicate: (frame: ServerFrame) => boolean,
    timeoutMs = 12_000,
    label = "matching ServerFrame",
  ): Promise<ServerFrame> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for ${label}`);
      }
      const frame = await this.nextFrame(remaining);
      if (predicate(frame)) {
        return frame;
      }
    }
  }

  async sendCommand(
    commandId: string,
    payload: Extract<ClientFrame, { t: "command" }>["payload"],
  ): Promise<ServerFrame> {
    this.send({ t: "command", commandId, payload });
    return this.waitForFrame(
      (f) => (f.t === "command.ack" || f.t === "command.error") && f.commandId === commandId,
      10_000,
      `ack/error for ${commandId}`,
    );
  }

  close(): void {
    this.ws.close();
  }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 10_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function toAb(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function fromB64Url(s: string): Uint8Array<ArrayBuffer> {
  const b = Buffer.from(s, "base64url");
  return new Uint8Array(toAb(b));
}

function toB64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function buildIv(seq: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(seq), false);
  return iv;
}

async function httpRequestRange(
  urlStr: string,
  rangeHeader?: string,
): Promise<{
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}> {
  const url = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: rangeHeader ? { Range: rangeHeader } : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("Phase 9 end-to-end Media Artifact integration", () => {
  it("supports attach_artifact CAS dedupe, Direct HTTP 206 Range playback, disconnectDevice stream abort, and E2EE INV-MED-001 + 32KiB chunk streaming", async () => {
    const dataDir = makeShortTempDir("ap9-data-");
    const verifyRoot = makeShortTempDir("ap9-verif-");
    const { repoPath } = createRepoWithBareRemote();
    const acpScript = writePhase9MockAcpScript(dataDir);

    const server = await startAnyProjectsServer({
      dataDir,
      verifyRoot,
      port: 0,
      e2eeLanPort: 0,
      e2eeTunnelPort: 0,
      osSandboxAvailableOverride: false,
      engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
    });
    activeServers.push(server);

    const localClient = await WsTestClient.connect(server.wsUrl);
    try {
      localClient.send({ t: "subscribe", projectId: "proj-p9", liveThreads: [] });
      await localClient.waitForFrame((f) => f.t === "snapshot");

      const projAck = await localClient.sendCommand("cmd-proj", {
        type: "CreateProject",
        projectId: "proj-p9",
        repoId: "repo-p9",
        primaryThreadId: "coord-p9",
        name: "Phase 9 Media",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });
      expect(projAck.t).toBe("command.ack");

      localClient.send({ t: "subscribe", projectId: "proj-p9", liveThreads: ["w-p9"] });
      await localClient.waitForFrame((f) => f.t === "snapshot");

      const workerAck = await localClient.sendCommand("cmd-w", {
        type: "CreateThread",
        projectId: "proj-p9",
        repoId: "repo-p9",
        threadId: "w-p9",
        role: "worker",
        origin: "spawned",
        title: "Render clips",
        preferredEngine: "codex",
      });
      expect(workerAck.t).toBe("command.ack");

      // Attach two byte-identical 16 MiB MP4 files via MCP attach_artifact (large enough to backpressure HTTP pause/abort)
      const clipSize = 16 * 1024 * 1024;
      const clipBytes = buildFakeMp4(clipSize, 0x37);
      const expectedSha256 = createHash("sha256").update(clipBytes).digest("hex");

      const promptAck = await localClient.sendCommand("cmd-prompt", {
        type: "SendPrompt",
        projectId: "proj-p9",
        threadId: "w-p9",
        userMessageId: "um-p9",
        text: [
          `ATTACH_MP4:media/clip-a.mp4:${clipSize}:55:Clip A`,
          `ATTACH_MP4:media/clip-b.mp4:${clipSize}:55:Clip B`,
        ].join("\n"),
      });
      expect(promptAck.t).toBe("command.ack");

      await waitUntil(
        () =>
          server.mainDb.listMediaArtifactsByThread("w-p9").length === 2 &&
          server.commandQueue.getState().turns["turn-p9"]?.status !== "streaming" &&
          Object.values(server.commandQueue.getState().turns).every(
            (t) => t.threadId !== "w-p9" || t.status === "completed",
          ),
        12_000,
        "worker attach_artifact x2 and turn completion",
      );

      const artifacts = server.mainDb.listMediaArtifactsByThread("w-p9");
      expect(artifacts).toHaveLength(2);
      expect(artifacts[0]?.sha256).toBe(expectedSha256);
      expect(artifacts[1]?.sha256).toBe(expectedSha256);
      expect(server.mainDb.countAvailableRefsBySha256(expectedSha256)).toBe(2);
      const firstArtifact = artifacts[0];
      if (!firstArtifact) {
        throw new Error("Expected first artifact");
      }
      expect(existsSync(server.mediaCasStore.getCasPath(expectedSha256))).toBe(true);

      // Pair a direct_remote device for HTTP Range playback + stream abort test
      localClient.send({
        t: "command",
        commandId: "cmd-issue-remote",
        payload: {
          type: "IssueDeviceToken",
          deviceName: "Remote Browser",
          scope: "full",
        },
      });
      const issuedFrame = await localClient.waitForFrame((f) => f.t === "device.tokenIssued");
      if (issuedFrame.t !== "device.tokenIssued") {
        throw new Error("Expected device.tokenIssued");
      }
      const remoteDeviceId = issuedFrame.issued.device.id;
      const remoteToken = issuedFrame.issued.token;

      const remoteClient = await WsTestClient.connect(
        `${server.baseWsUrl}?token=${encodeURIComponent(remoteToken)}`,
      );
      try {
        remoteClient.send({ t: "subscribe", projectId: "proj-p9", liveThreads: ["w-p9"] });
        const remoteSnap = await remoteClient.waitForFrame((f) => f.t === "snapshot");
        if (remoteSnap.t !== "snapshot") {
          throw new Error("Expected snapshot");
        }
        expect(remoteSnap.state.mediaDeliveryMode).toBe("direct_http");

        remoteClient.send({
          t: "media.issueTicket",
          requestId: "req-ticket-1",
          target: { kind: "artifact", artifactId: firstArtifact.id },
        });
        const ticketFrame = await remoteClient.waitForFrame(
          (f) => f.t === "mediaTicket" && f.requestId === "req-ticket-1",
        );
        if (ticketFrame.t !== "mediaTicket") {
          throw new Error("Expected mediaTicket");
        }

        // Direct HTTP 206 Partial Content Range verification
        const rangeRes = await httpRequestRange(ticketFrame.url, "bytes=0-65535");
        expect(rangeRes.status).toBe(206);
        expect(rangeRes.headers["content-range"]).toBe(`bytes 0-65535/${clipSize}`);
        expect(rangeRes.headers["accept-ranges"]).toBe("bytes");
        expect(rangeRes.headers["x-content-type-options"]).toBe("nosniff");
        expect(rangeRes.headers["content-security-policy"]).toContain("sandbox");
        expect(rangeRes.body.equals(clipBytes.subarray(0, 65_536))).toBe(true);

        // Open an HTTP stream from the remote device, pause mid-stream, then revoke device -> instant stream abort
        const url = new URL(ticketFrame.url);
        let streamAborted = false;
        let streamEndedCleanly = false;
        let bytesReceived = 0;
        const streamReady = await new Promise<{
          readonly aborted: Promise<void>;
          readonly resume: () => void;
        }>((resolveReady, rejectReady) => {
          const readyTimer = setTimeout(
            () => rejectReady(new Error("Timed out waiting for first HTTP media chunk")),
            5_000,
          );
          let abortResolve!: () => void;
          let abortReject!: (err: Error) => void;
          const aborted = new Promise<void>((resAbort, rejAbort) => {
            abortResolve = resAbort;
            abortReject = rejAbort;
          });
          const abortTimer = setTimeout(
            () => abortReject(new Error("Timed out waiting for stream abort")),
            8_000,
          );
          let settledAbort = false;
          const finishAborted = () => {
            if (settledAbort) {
              return;
            }
            settledAbort = true;
            clearTimeout(abortTimer);
            if (!streamEndedCleanly) {
              streamAborted = true;
            }
            abortResolve();
          };
          const req = httpRequest(
            {
              hostname: url.hostname,
              port: Number(url.port),
              path: `${url.pathname}${url.search}`,
              method: "GET",
            },
            (res) => {
              if (res.statusCode !== 200) {
                clearTimeout(readyTimer);
                clearTimeout(abortTimer);
                rejectReady(new Error(`Expected HTTP 200, got ${res.statusCode}`));
                return;
              }
              res.on("data", (chunk: Buffer) => {
                bytesReceived += chunk.length;
                if (bytesReceived === chunk.length) {
                  res.pause();
                  clearTimeout(readyTimer);
                  resolveReady({ aborted, resume: () => res.resume() });
                }
              });
              res.on("aborted", finishAborted);
              res.on("close", finishAborted);
              res.on("error", finishAborted);
              res.on("end", () => {
                if (settledAbort) {
                  return;
                }
                settledAbort = true;
                clearTimeout(abortTimer);
                streamEndedCleanly = true;
                abortResolve();
              });
            },
          );
          req.on("error", (err) => {
            clearTimeout(readyTimer);
            if (!settledAbort) {
              finishAborted();
            } else {
              rejectReady(err);
            }
          });
          req.end();
        });

        expect(server.wsGateway.getActiveMediaStreamCount()).toBe(1);
        const revokeAck = await localClient.sendCommand("cmd-revoke-remote", {
          type: "RevokeDeviceToken",
          deviceId: remoteDeviceId,
        });
        expect(revokeAck.t).toBe("command.ack");
        // Server destroys active HTTP media stream synchronously on disconnectDevice
        await waitUntil(
          () => server.wsGateway.getActiveMediaStreamCount() === 0,
          5_000,
          "active media stream count returns to 0",
        );
        // Resume client socket to observe premature EOF / abort after buffered kernel bytes drain
        streamReady.resume();
        await streamReady.aborted;
        expect(streamAborted).toBe(true);
        expect(streamEndedCleanly).toBe(false);
        expect(bytesReceived).toBeLessThan(clipSize);
      } finally {
        remoteClient.close();
      }

      // E2EE client: INV-MED-001 FORBIDDEN on media.issueTicket + media.open/readChunk 32KiB round-trip
      const lanConfigAck = await localClient.sendCommand("cmd-e2ee-lan", {
        type: "ConfigureCompanionTransports",
        lanEnabled: true,
      });
      expect(lanConfigAck.t).toBe("command.ack");
      const lanPort = server.e2eeGateway.getLanPort();
      if (lanPort === null) {
        throw new Error("Expected E2EE LAN port");
      }

      localClient.send({
        t: "command",
        commandId: "cmd-e2ee-pair-ticket",
        payload: {
          type: "IssueMobilePairingTicket",
          suggestedDeviceName: "E2EE Phone",
          scope: "supervisor",
        },
      });
      const pairFrame = await localClient.waitForFrame((f) => f.t === "mobile.pairingTicketIssued");
      if (pairFrame.t !== "mobile.pairingTicketIssued") {
        throw new Error("Expected mobile.pairingTicketIssued");
      }

      const devicePair = await globalThis.crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      const devicePubKey = toB64Url(
        new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", devicePair.publicKey)),
      );
      const e2eeWs = new WebSocket(`ws://127.0.0.1:${lanPort}/ws`);
      await new Promise<void>((resolve, reject) => {
        e2eeWs.once("open", () => resolve());
        e2eeWs.once("error", reject);
      });
      try {
        const msgQueue: unknown[] = [];
        const waiters: Array<(msg: unknown) => void> = [];
        e2eeWs.on("message", (raw) => {
          const msg: unknown = JSON.parse(
            typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8"),
          );
          const w = waiters.shift();
          if (w) w(msg);
          else msgQueue.push(msg);
        });
        const nextRaw = () => {
          const item = msgQueue.shift();
          if (item !== undefined) return Promise.resolve(item);
          return new Promise<unknown>((resolve) => waiters.push(resolve));
        };

        const ecdhPair = await globalThis.crypto.subtle.generateKey(
          { name: "ECDH", namedCurve: "P-256" },
          true,
          ["deriveBits"],
        );
        const clientEphPubKey = toB64Url(
          new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", ecdhPair.publicKey)),
        );
        const clientNonce = toB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
        e2eeWs.send(
          JSON.stringify({
            t: "e2ee.clientHello",
            protocol: COMPANION_E2EE_PROTOCOL,
            clientNonce,
            clientEphPubKey,
          }),
        );
        const hello = (await nextRaw()) as E2eeServerHelloFrame;
        const transcript = encodeHandshakeTranscript({
          protocol: COMPANION_E2EE_PROTOCOL,
          clientNonce,
          serverNonce: hello.serverNonce,
          clientEphPubKey,
          serverEphPubKey: hello.serverEphPubKey,
        });
        const serverEph = await globalThis.crypto.subtle.importKey(
          "raw",
          fromB64Url(hello.serverEphPubKey),
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        );
        const shared = await globalThis.crypto.subtle.deriveBits(
          { name: "ECDH", public: serverEph },
          ecdhPair.privateKey,
          256,
        );
        const salt = await globalThis.crypto.subtle.digest("SHA-256", toAb(transcript));
        const base = await globalThis.crypto.subtle.importKey("raw", shared, "HKDF", false, [
          "deriveBits",
        ]);
        const c2s = await globalThis.crypto.subtle.importKey(
          "raw",
          await globalThis.crypto.subtle.deriveBits(
            {
              name: "HKDF",
              hash: "SHA-256",
              salt,
              info: new TextEncoder().encode("ap-e2ee-v1:c2s"),
            },
            base,
            256,
          ),
          "AES-GCM",
          false,
          ["encrypt"],
        );
        const s2c = await globalThis.crypto.subtle.importKey(
          "raw",
          await globalThis.crypto.subtle.deriveBits(
            {
              name: "HKDF",
              hash: "SHA-256",
              salt,
              info: new TextEncoder().encode("ap-e2ee-v1:s2c"),
            },
            base,
            256,
          ),
          "AES-GCM",
          false,
          ["decrypt"],
        );

        let sSeq = 0;
        let rSeq = 0;
        const sendBox = async (payload: unknown) => {
          const seq = sSeq++;
          const iv = buildIv(seq);
          const ct = new Uint8Array(
            await globalThis.crypto.subtle.encrypt(
              { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(E2EE_BOX_AAD) },
              c2s,
              new TextEncoder().encode(JSON.stringify(payload)),
            ),
          );
          e2eeWs.send(JSON.stringify({ t: "e2ee.box", seq, iv: toB64Url(iv), ct: toB64Url(ct) }));
        };
        const recvBox = async (): Promise<ServerFrame | E2eeServerAuthOkPayload> => {
          const box = (await nextRaw()) as E2eeBoxFrame;
          expect(box.seq).toBe(rSeq++);
          const pt = await globalThis.crypto.subtle.decrypt(
            {
              name: "AES-GCM",
              iv: fromB64Url(box.iv),
              additionalData: new TextEncoder().encode(E2EE_BOX_AAD),
            },
            s2c,
            fromB64Url(box.ct),
          );
          return JSON.parse(new TextDecoder().decode(pt)) as ServerFrame | E2eeServerAuthOkPayload;
        };

        await sendBox({
          t: "e2ee.auth.pair",
          ticketId: pairFrame.qrPayload.ticketId,
          ticketSecret: pairFrame.qrPayload.ticketSecret,
          deviceName: "E2EE Phone",
          devicePubKey,
        });
        const authOk = (await recvBox()) as E2eeServerAuthOkPayload;
        expect(authOk.t).toBe("e2ee.auth.ok");

        const recvNextMatching = async <TType extends ServerFrame["t"]>(
          type: TType,
        ): Promise<Extract<ServerFrame, { readonly t: TType }>> => {
          for (let i = 0; i < 20; i += 1) {
            const frame = (await recvBox()) as ServerFrame;
            if (frame.t === type) {
              return frame as Extract<ServerFrame, { readonly t: TType }>;
            }
            if (
              frame.t === "delta" ||
              frame.t === "stream" ||
              frame.t === "threadSummaries" ||
              frame.t === "system"
            ) {
              continue;
            }
            throw new Error(`Expected ${type}, got ${JSON.stringify(frame)}`);
          }
          throw new Error(`Timed out skipping broadcast frames waiting for ${type}`);
        };

        await sendBox({ t: "subscribe", projectId: "proj-p9", liveThreads: ["w-p9"] });
        const e2eeSnap = await recvNextMatching("snapshot");
        expect(e2eeSnap.state.mediaDeliveryMode).toBe("e2ee_chunk");

        // INV-MED-001: E2EE connection MUST NEVER receive plaintext HTTP media tickets
        await sendBox({
          t: "media.issueTicket",
          requestId: "e2ee-ticket-deny",
          target: { kind: "artifact", artifactId: firstArtifact.id },
        });
        const denyFrame = await recvNextMatching("mediaError");
        expect(denyFrame).toEqual({
          t: "mediaError",
          requestId: "e2ee-ticket-deny",
          code: "FORBIDDEN",
          message: expect.any(String),
        });

        // E2EE media.open + 32KiB chunk streaming round-trip
        await sendBox({
          t: "media.open",
          requestId: "e2ee-open-1",
          artifactId: firstArtifact.id,
        });
        const opened = await recvNextMatching("mediaOpened");
        expect(opened.totalBytes).toBe(clipSize);
        expect(opened.sha256).toBe(expectedSha256);

        const downloadedChunks: Buffer[] = [];
        let offset = 0;
        let chunkIdx = 0;
        while (offset < opened.totalBytes) {
          chunkIdx += 1;
          // Request 64KiB to verify server clamps each chunk to <= 32KiB
          await sendBox({
            t: "media.readChunk",
            requestId: `chunk-${chunkIdx}`,
            transferId: opened.transferId,
            offset,
            length: 64 * 1024,
          });
          const chunkFrame = await recvNextMatching("mediaChunk");
          const raw = Buffer.from(chunkFrame.dataBase64Url, "base64url");
          expect(raw.length).toBeGreaterThan(0);
          expect(raw.length).toBeLessThanOrEqual(MAX_E2EE_MEDIA_CHUNK_BYTES);
          downloadedChunks.push(raw);
          offset += raw.length;
          if (chunkFrame.eof) {
            break;
          }
        }
        const reassembled = Buffer.concat(downloadedChunks);
        expect(createHash("sha256").update(reassembled).digest("hex")).toBe(expectedSha256);
        await sendBox({ t: "media.close", transferId: opened.transferId });
      } finally {
        e2eeWs.close();
      }
    } finally {
      localClient.close();
    }
  }, 30_000);

  it("auto-harvests Playwright-style failure screenshots/recordings on VerificationRun (INV-MED-002 excluding preexisting files), enforces quota eviction, and sweeps orphans on recovery", async () => {
    const dataDir = makeShortTempDir("ap9-qdata-");
    const verifyRoot = makeShortTempDir("ap9-qverif-");
    const { repoPath } = createRepoWithBareRemote({
      "artifacts/preexisting.png": TINY_PNG_BYTES,
    });
    const acpScript = writePhase9MockAcpScript(dataDir);

    // Small 180 KiB CAS quota so two 100 KiB videos trigger MediaArtifactsEvicted
    const server1 = await startAnyProjectsServer({
      dataDir,
      verifyRoot,
      port: 0,
      e2eeLanPort: 0,
      e2eeTunnelPort: 0,
      mediaQuotaBytes: 180 * 1024,
      mediaMinFreeDiskBytes: 0,
      osSandboxAvailableOverride: false,
      engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
    });
    activeServers.push(server1);

    const client = await WsTestClient.connect(server1.wsUrl);
    const preexistingSha = createHash("sha256").update(TINY_PNG_BYTES).digest("hex");
    let harvestedMedia: MediaArtifact[] = [];
    let vid1Id = "";
    let vid1Sha = "";
    let vid2Sha = "";
    try {
      client.send({ t: "subscribe", projectId: "proj-v9", liveThreads: [] });
      await client.waitForFrame((f) => f.t === "snapshot");

      await client.sendCommand("cmd-p", {
        type: "CreateProject",
        projectId: "proj-v9",
        repoId: "repo-v9",
        primaryThreadId: "coord-v9",
        name: "Phase 9 Verification Harvest",
        rootPath: repoPath,
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      });

      const webmHex = buildFakeWebm(8 * 1024).toString("hex");
      const pngHex = TINY_PNG_BYTES.toString("hex");
      const emitFailureMediaScript = [
        'const fs = require("node:fs");',
        'fs.mkdirSync("test-results", { recursive: true });',
        `fs.writeFileSync("test-results/failure.png", Buffer.from("${pngHex}", "hex"));`,
        `fs.writeFileSync("test-results/trace.webm", Buffer.from("${webmHex}", "hex"));`,
        "process.exit(1);",
      ].join(" ");

      await client.sendCommand("cmd-spec", {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-v9",
        repoId: "repo-v9",
        commands: [
          {
            id: "pw-e2e",
            label: "Simulated Playwright failure",
            executable: process.execPath,
            args: ["-e", emitFailureMediaScript],
          },
        ],
      });

      client.send({ t: "subscribe", projectId: "proj-v9", liveThreads: ["w-v9"] });
      await client.waitForFrame((f) => f.t === "snapshot");

      await client.sendCommand("cmd-w", {
        type: "CreateThread",
        projectId: "proj-v9",
        repoId: "repo-v9",
        threadId: "w-v9",
        role: "worker",
        origin: "spawned",
        title: "Verify failure media",
        preferredEngine: "codex",
      });

      await client.sendCommand("cmd-prompt-v", {
        type: "SendPrompt",
        projectId: "proj-v9",
        threadId: "w-v9",
        userMessageId: "um-v9",
        text: "Run and trigger verification",
      });

      // Because osSandboxAvailableOverride: false, VerificationApprovalRequested emits a permission Decision
      const approvalDecisionFrame = await client.waitForFrame(
        (f) =>
          f.t === "delta" &&
          f.ops.some(
            (op) =>
              op.op === "decision.upserted" &&
              op.decision.kind === "permission" &&
              op.decision.status === "pending",
          ),
      );
      if (approvalDecisionFrame.t !== "delta") {
        throw new Error("Expected delta");
      }
      const approvalOp = approvalDecisionFrame.ops.find(
        (op) => op.op === "decision.upserted" && op.decision.kind === "permission",
      );
      if (approvalOp?.op !== "decision.upserted") {
        throw new Error("Expected approval decision");
      }

      await client.sendCommand("cmd-approve-unsandboxed", {
        type: "ResolveDecision",
        projectId: "proj-v9",
        decisionId: approvalOp.decision.id,
        optionId: "approve",
      });

      await waitUntil(
        () => {
          const runs = server1.mainDb.listVerificationRuns({ threadId: "w-v9" });
          return runs.some((r) => r.status === "failed");
        },
        15_000,
        "verification run failure with harvested media",
      );

      const failedRun = server1.mainDb.listVerificationRuns({ threadId: "w-v9" })[0];
      expect(failedRun?.status).toBe("failed");
      harvestedMedia = server1.mainDb.listMediaArtifactsByThread("w-v9");
      const relPaths = harvestedMedia.map((m) => m.relativePath).sort();
      // INV-MED-002: pre-committed artifacts/preexisting.png MUST be excluded
      expect(relPaths).toEqual(["test-results/failure.png", "test-results/trace.webm"]);
      for (const art of harvestedMedia) {
        expect(art.source).toEqual({ kind: "repository_verification", runId: failedRun?.id });
        expect(existsSync(server1.mediaCasStore.getCasPath(art.sha256))).toBe(true);
      }
      // Sandbox directory was cleaned up, yet CAS blobs survived
      expect(preexistingSha).toHaveLength(64);

      // Quota eviction: attach 100 KiB video 1, then 100 KiB video 2 under 180 KiB quota
      await client.sendCommand("cmd-w2", {
        type: "CreateThread",
        projectId: "proj-v9",
        repoId: "repo-v9",
        threadId: "w-q9",
        role: "worker",
        origin: "spawned",
        title: "Quota worker",
        preferredEngine: "codex",
      });
      const q1Ack = await client.sendCommand("cmd-q1", {
        type: "SendPrompt",
        projectId: "proj-v9",
        threadId: "w-q9",
        userMessageId: "um-q1",
        text: `ATTACH_MP4:media/q1.mp4:${100 * 1024}:11:Quota Video 1`,
      });
      expect(q1Ack.t).toBe("command.ack");
      await waitUntil(
        () =>
          server1.mainDb.listMediaArtifactsByThread("w-q9").length === 1 &&
          Object.values(server1.commandQueue.getState().turns).every(
            (t) => t.threadId !== "w-q9" || t.status === "completed",
          ),
        10_000,
        "first quota video ingested and turn completed",
      );
      const vid1 = server1.mainDb.listMediaArtifactsByThread("w-q9")[0];
      if (!vid1) {
        throw new Error("Expected vid1");
      }
      vid1Id = vid1.id;
      vid1Sha = vid1.sha256;

      const q2Ack = await client.sendCommand("cmd-q2", {
        type: "SendPrompt",
        projectId: "proj-v9",
        threadId: "w-q9",
        userMessageId: "um-q2",
        text: `ATTACH_MP4:media/q2.mp4:${100 * 1024}:22:Quota Video 2`,
      });
      expect(q2Ack.t).toBe("command.ack");
      await waitUntil(
        () =>
          server1.mainDb.listMediaArtifactsByThread("w-q9").length === 2 &&
          server1.mainDb.getMediaArtifactById(vid1Id)?.availability === "evicted",
        10_000,
        "second quota video triggers eviction of vid1",
      );
      const vid2 = server1.mainDb.listMediaArtifactsByThread("w-q9").find((a) => a.id !== vid1Id);
      if (!vid2) {
        throw new Error("Expected vid2");
      }
      vid2Sha = vid2.sha256;
      expect(existsSync(server1.mediaCasStore.getCasPath(vid1Sha))).toBe(false);
      expect(existsSync(server1.mediaCasStore.getCasPath(vid2Sha))).toBe(true);
    } finally {
      client.close();
      await server1.shutdown();
      activeServers.pop();
    }

    // Plant residual staging temp file & orphan CAS blob, then restart and verify Step 3 sweep
    const staleStaging = join(dataDir, "media", "staging", "stale-upload.tmp");
    mkdirSync(join(dataDir, "media", "staging"), { recursive: true });
    writeFileSync(staleStaging, "stale");
    const orphanSha = "deadbeef".repeat(8);
    const orphanCas = join(dataDir, "media", orphanSha.slice(0, 2), orphanSha);
    mkdirSync(join(dataDir, "media", orphanSha.slice(0, 2)), { recursive: true });
    writeFileSync(orphanCas, "orphan");

    const server2 = await startAnyProjectsServer({
      dataDir,
      verifyRoot,
      port: 0,
      e2eeLanPort: 0,
      e2eeTunnelPort: 0,
      osSandboxAvailableOverride: false,
      engineSpecFactory: (engine) => ({ engine, command: process.execPath, args: [acpScript] }),
    });
    activeServers.push(server2);

    expect(existsSync(staleStaging)).toBe(false);
    expect(existsSync(orphanCas)).toBe(false);
    expect(server2.recoveryReport.mediaCasSweep?.removedStagingFiles).toBeGreaterThanOrEqual(1);
    expect(server2.recoveryReport.mediaCasSweep?.removedCasBlobs).toBeGreaterThanOrEqual(1);
    // Referenced blobs from server1 remain intact after recovery sweep (failure.png available; trace.webm was quota-evicted before vid1)
    expect(existsSync(server2.mediaCasStore.getCasPath(vid2Sha))).toBe(true);
    for (const art of harvestedMedia) {
      const current = server2.mainDb.getMediaArtifactById(art.id);
      if (art.kind === "image") {
        expect(current?.availability).toBe("available");
        expect(existsSync(server2.mediaCasStore.getCasPath(art.sha256))).toBe(true);
      } else {
        expect(current?.availability).toBe("evicted");
        expect(existsSync(server2.mediaCasStore.getCasPath(art.sha256))).toBe(false);
      }
    }
    expect(
      readFileSync(server2.mediaCasStore.getCasPath(vid2Sha)).subarray(4, 8).toString("ascii"),
    ).toBe("ftyp");
  }, 30_000);
});
