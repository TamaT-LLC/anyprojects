import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  inspectProcess,
  type OsProcessInfo,
  type ProcessIdentity,
  resolveAskpassLaunchSpec,
  socketPeerPid,
  verifyProcessIdentity,
} from "@anyprojects/mcp-bridge";

const run = promisify(execFile);
const protocolError = () => new Error("askpass_protocol_error");

async function helperIdentity(pid: number, shim: ProcessIdentity) {
  const uid = process.getuid?.();
  if (!uid || pid <= 1 || pid === shim.pid) return;
  const helper = await inspectProcess(pid);
  if (!helper) return;
  // shim 直下は sudo。その下にいる同一ユーザーの helper だけを認める。
  let ancestor = helper;
  for (let depth = 0; depth < 8; depth++) {
    const parent = await inspectProcess(ancestor.ppid);
    if (!parent) return;
    if (parent.pid === shim.pid) {
      if (!depth || !verifyProcessIdentity(shim, parent)) return;
      const { stdout } = await run("/bin/ps", ["-p", String(pid), "-o", "uid=,ruid="], {
        timeout: 1000,
      });
      const ids = stdout.trim().split(/\s+/);
      if (ids.length !== 2 || !ids.every((id) => Number(id) === uid)) return;
      const live = await inspectProcess(pid);
      if (live?.ppid === helper.ppid && verifyProcessIdentity(helper, live)) return helper;
      return;
    }
    ancestor = parent;
  }
}

async function peerIdentity(socket: Socket, pid: number, shim: ProcessIdentity) {
  if ((await socketPeerPid(socket)) !== pid) throw protocolError();
  return helperIdentity(pid, shim);
}

function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function prepareAskpass(onReady: () => void, onFailure: () => void) {
  const launch = resolveAskpassLaunchSpec();
  const limit = process.platform === "darwin" ? 103 : 107;
  const prefix = join(tmpdir(), "ap-");
  const dir = mkdtempSync(Buffer.byteLength(`${prefix}XXXXXX/s`) <= limit ? prefix : "/tmp/ap-");
  const path = join(dir, "s");
  const wrapper = join(dir, "askpass");
  const tokenFile = join(dir, "t");
  const token = randomBytes(32);
  let shim: ProcessIdentity | undefined;
  let helper: OsProcessInfo | undefined;
  let client: Socket | undefined;
  let closed = false;
  let sent = false;
  let timer: NodeJS.Timeout | undefined;

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    token.fill(0);
    if (server.listening) server.close();
    rmSync(tokenFile, { force: true });
    client?.end();
  }
  function fail() {
    if (closed || sent) return;
    close();
    onFailure();
  }

  async function authenticate(socket: Socket, line: string) {
    const hello = JSON.parse(line);
    if (
      !shim ||
      !hello ||
      Object.keys(hello).length !== 3 ||
      hello.v !== 1 ||
      typeof hello.token !== "string" ||
      !/^[a-f0-9]{64}$/.test(hello.token) ||
      !Number.isSafeInteger(hello.pid)
    )
      throw protocolError();
    const bytes = Buffer.from(hello.token, "hex");
    const match = timingSafeEqual(token, bytes);
    bytes.fill(0);
    token.fill(0);
    if (!match) throw protocolError();
    const identity = await peerIdentity(socket, hello.pid, shim);
    if (!identity) throw protocolError();
    if (closed) return;
    helper = identity;
    clearTimeout(timer);
    onReady();
  }
  const server = createServer((socket) => {
    if (closed || client) {
      socket.destroy();
      return;
    }
    socket.on("error", fail);
    client = socket;
    server.close();
    timer = setTimeout(fail, 2000);
    let hello = "";
    let complete = false;
    socket.on("close", fail);
    socket.on("end", fail);
    socket.on("data", (data: Buffer) => {
      if (complete || hello.length + data.length > 1024) {
        fail();
        return;
      }
      hello += data.toString("latin1");
      const end = hello.indexOf("\n");
      if (end < 0) return;
      if (end !== hello.length - 1) {
        fail();
        return;
      }
      complete = true;
      void authenticate(socket, hello).catch(fail);
      hello = "";
    });
  });
  try {
    if (Buffer.byteLength(path) > limit) throw protocolError();
    chmodSync(dir, 0o700);
    writeFileSync(tokenFile, token.toString("hex"), { mode: 0o600, flag: "wx" });
    const exec = [launch.command, launch.cliPath, dir].map(quote).join(" ");
    writeFileSync(
      wrapper,
      "#!/bin/sh\n" +
        (launch.electron ? "export ELECTRON_RUN_AS_NODE=1\n" : "") +
        "exec " +
        exec +
        "\n",
      { mode: 0o700, flag: "wx" },
    );
    server.listen(path);
    await once(server, "listening");
    server.on("error", fail);
    chmodSync(path, 0o600);
  } catch {
    try {
      close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    throw protocolError();
  }

  return {
    wrapper,
    bind(identity: ProcessIdentity) {
      shim = identity;
    },
    retried: () => existsSync(join(dir, "retry")),
    close,
    async killHungHelper() {
      if (!helper || !shim || sent || !closed) return;
      const live = await helperIdentity(helper.pid, shim).catch(() => undefined);
      if (live && verifyProcessIdentity(helper, live)) {
        try {
          process.kill(helper.pid, "SIGKILL");
        } catch {
          /* 終了との競合 */
        }
      }
    },
    async send(bytes: Buffer, authorize: () => void) {
      const socket = client;
      if (!helper || !shim || closed || sent || !socket || socket.destroyed) throw protocolError();
      let frame: Buffer | undefined;
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            socket.destroy();
            reject(protocolError());
          }, 10000);
        });
        const current = await Promise.race([peerIdentity(socket, helper.pid, shim), timeout]);
        if (!current || !verifyProcessIdentity(helper, current) || closed || socket.destroyed)
          throw protocolError();
        authorize();
        sent = true;
        const packet = Buffer.allocUnsafeSlow(4 + bytes.length);
        frame = packet;
        packet.writeUInt32BE(bytes.length);
        bytes.copy(packet, 4);
        const written = new Promise<void>((resolve, reject) => {
          socket.once("error", () => reject(protocolError()));
          socket.end(packet, () => resolve());
        });
        await Promise.race([written, timeout]);
      } finally {
        clearTimeout(timer);
        frame?.fill(0);
      }
    },
    dispose() {
      try {
        close();
        client?.destroy();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
export type PrivilegedAskpass = Awaited<ReturnType<typeof prepareAskpass>>;
