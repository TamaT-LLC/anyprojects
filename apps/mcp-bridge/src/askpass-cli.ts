import { readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";

async function main(dir: string) {
  if (!dir || !path.isAbsolute(dir)) return 1;
  const file = path.join(dir, "t");
  let token: string;
  try {
    token = readFileSync(file, "ascii");
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      writeFileSync(path.join(dir, "retry"), "", { flag: "wx", mode: 0o600 });
    return 1;
  }
  if (!/^[0-9a-f]{64}$/.test(token)) return 1;
  const socket = createConnection(path.join(dir, "s"));
  const frame = Buffer.allocUnsafeSlow(1027);
  let offset = 0;
  try {
    socket.write(`${JSON.stringify({ v: 1, token, pid: process.pid })}\n`);
    socket.setTimeout(135000, () => socket.destroy());
    // EOF まで照合し、余分なバイトや途中切断では何も出力しない。
    for await (const chunk of socket) {
      try {
        if (offset + chunk.length > frame.length) return 1;
        offset += chunk.copy(frame, offset);
        if (
          offset >= 4 &&
          (frame.readUInt32BE() > 1023 ||
            frame.readUInt32BE() < 1 ||
            offset > 4 + frame.readUInt32BE())
        )
          return 1;
      } finally {
        chunk.fill(0);
      }
    }
    if (offset < 5 || frame.readUInt32BE() !== offset - 4) return 1;
    return writeSync(1, frame.subarray(4, offset)) === offset - 4 ? 0 : 1;
  } finally {
    frame.fill(0);
    socket.destroy();
  }
}
main(process.argv[2] ?? "").then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 1;
  },
);
