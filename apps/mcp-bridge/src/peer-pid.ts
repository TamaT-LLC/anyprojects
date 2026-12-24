import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";

const binary = fileURLToPath(new URL("../native-bin/peer-pid", import.meta.url));

// ソケットを直接複製して渡す。PID の申告値やソケットのパスは使用しない。
export async function socketPeerPid(socket: Socket): Promise<number | undefined> {
  if (process.platform !== "darwin" || socket.destroyed) return;
  const reading = socket.readableFlowing;
  const child = spawn(binary, [], {
    stdio: ["ignore", "pipe", "ignore", socket],
    env: {},
    timeout: 1000,
    killSignal: "SIGKILL",
  });
  // fd の引き渡しで Node が pause する。検査側は読み取らないので直ちに元に戻す。
  if (reading && !socket.destroyed) socket.resume();
  let output = "";
  child.stdout?.setEncoding("ascii").on("data", (chunk: string) => {
    output += chunk;
  });
  const [status] = await once(child, "close");
  if (status === 0 && /^[1-9]\d*\n$/.test(output)) return Number(output);
}
