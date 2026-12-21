// Node 専用のサブパス。Web 用のエントリポイントからは公開しない。
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { Socket } from "node:net";

export const AUTH_LINE_BYTES = 4096;
export const AUTH_TIMEOUT_MS = 5000;
type Channel = "control" | "mcp";
export interface IpcCredential {
  keyId: string;
  secret: Buffer;
}

export async function readControlSecret(path: string): Promise<Buffer | null> {
  const before = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!before) return null;
  if (!before.isFile()) throw new Error("Unsafe control key");
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.ino !== before.ino ||
      info.dev !== before.dev ||
      info.size !== 64 ||
      (process.platform !== "win32" &&
        (info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600))
    ) {
      throw new Error("Unsafe control key");
    }
    const key = await file.readFile("utf8");
    if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error("Invalid control key");
    return Buffer.from(key, "hex");
  } finally {
    await file.close();
  }
}

function proof(secret: Buffer, role: "S" | "C", channel: Channel, cn: Buffer, sn: Buffer): Buffer {
  return createHmac("sha256", secret)
    .update(`AP-${role}:${channel}`)
    .update(cn)
    .update(sn)
    .digest();
}

function matches(value: unknown, expected: Buffer): boolean {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{64}$/i.test(value) &&
    timingSafeEqual(expected, Buffer.from(value, "hex"))
  );
}

function nonce(value: unknown): Buffer | null {
  return typeof value === "string" && /^(?:[a-f0-9]{2}){16,64}$/i.test(value)
    ? Buffer.from(value, "hex")
    : null;
}

function frame(line: string): Record<string, unknown> {
  try {
    const obj = JSON.parse(line);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch {
    return {};
  }
  return {};
}

function encode(kind: string, fields: Record<string, string> = {}): string {
  return `${JSON.stringify({ kind, v: 2, ...fields })}\n`;
}

// 既存の NDJSON フレーマーで同期的に処理し、同一チャンク内の後続行にも状態を反映する。
export class ServerHandshake {
  private expected: Buffer | null = null;
  private keyId = "";
  private readonly channel: Channel;
  private readonly lookup: (keyId: string) => Buffer | undefined;
  private readonly write: (line: string) => void;
  private readonly timer: NodeJS.Timeout;
  constructor(options: {
    channel: Channel;
    lookup: (keyId: string) => Buffer | undefined;
    write: (line: string) => void;
    expire: () => void;
    timeoutMs?: number | undefined;
  }) {
    this.channel = options.channel;
    this.lookup = options.lookup;
    this.write = options.write;
    this.timer = setTimeout(options.expire, options.timeoutMs ?? AUTH_TIMEOUT_MS).unref();
  }
  close(): void {
    clearTimeout(this.timer);
  }
  receive(line: string): "legacy" | "pending" | "denied" | { keyId: string } {
    const msg = frame(line);
    if (this.expected) {
      if (
        msg.kind !== "auth.prove" ||
        msg.v !== 2 ||
        !matches(msg.cp, this.expected) ||
        !this.lookup(this.keyId)
      )
        return "denied";
      this.close();
      this.write(encode("auth.ok"));
      return { keyId: this.keyId };
    }
    if (typeof msg.kind !== "string" || !msg.kind.startsWith("auth.")) return "legacy";
    const cn = nonce(msg.cn);
    if (msg.kind !== "auth.hello" || msg.v !== 2 || typeof msg.keyId !== "string" || !cn)
      return "denied";
    const secret = this.lookup(msg.keyId);
    if (secret?.length !== 32) return "denied";
    const sn = randomBytes(16);
    this.keyId = msg.keyId;
    this.expected = proof(secret, "C", this.channel, cn, sn);
    this.write(
      encode("auth.challenge", {
        sn: sn.toString("hex"),
        sp: proof(secret, "S", this.channel, cn, sn).toString("hex"),
      }),
    );
    return "pending";
  }
}

export function authenticateClient(
  socket: Socket,
  channel: Channel,
  credential: IpcCredential,
  allowLegacy = false,
): Promise<"ok" | "legacy"> {
  const { keyId, secret } = credential;
  const cn = randomBytes(16);
  return new Promise((resolve, reject) => {
    let proved = false;
    let pending = Buffer.alloc(0);
    const timer = setTimeout(fail, AUTH_TIMEOUT_MS).unref();
    function cleanup() {
      clearTimeout(timer);
      socket.off("data", receive);
      socket.off("error", fail);
      socket.off("close", fail);
    }
    function fail() {
      cleanup();
      socket.destroy();
      reject(new Error("UNAUTHORIZED"));
    }
    function receive(chunk: Buffer) {
      if (pending.length + chunk.length > AUTH_LINE_BYTES + 1) return fail();
      pending = Buffer.concat([pending, chunk]);
      const end = pending.indexOf(10);
      if (end === -1 && pending.length <= AUTH_LINE_BYTES) return;
      // RPC はまだ送信していないため、余分な行はプロトコル違反。
      if (end !== pending.length - 1) return fail();
      const msg = frame(pending.toString("utf8", 0, end));
      pending = Buffer.alloc(0);
      if (proved) {
        if (msg.kind !== "auth.ok" || msg.v !== 2) return fail();
        cleanup();
        resolve("ok");
        return;
      }
      if (
        channel === "control" &&
        allowLegacy &&
        process.platform !== "win32" &&
        msg.kind === "response" &&
        msg.ok === false &&
        msg.id === "" &&
        msg.method === null &&
        typeof msg.error === "object" &&
        msg.error &&
        "code" in msg.error &&
        (msg.error.code === "BAD_REQUEST" || msg.error.code === "UNSUPPORTED_PROTOCOL")
      ) {
        cleanup();
        socket.destroy();
        resolve("legacy");
        return;
      }
      const sn = nonce(msg.sn);
      if (
        msg.kind !== "auth.challenge" ||
        msg.v !== 2 ||
        !sn ||
        !matches(msg.sp, proof(secret, "S", channel, cn, sn))
      )
        return fail();
      proved = true;
      socket.write(
        encode("auth.prove", { cp: proof(secret, "C", channel, cn, sn).toString("hex") }),
      );
    }
    if (secret.length !== 32) return fail();
    socket.on("data", receive);
    socket.once("error", fail);
    socket.once("close", fail);
    socket.write(encode("auth.hello", { keyId, cn: cn.toString("hex") }));
  });
}
