import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveAskpassLaunchSpec, spawnWithShim } from "../src/index.js";

it.skipIf(process.platform === "win32")(
  "shim は既定の pipe と明示した ignore を区別する",
  async () => {
    const options = {
      command: process.execPath,
      args: ["-e", "process.stdin.resume()"],
      threadId: "test",
    };
    const pipe = spawnWithShim(options);
    pipe.child.stdin.end("test");
    expect((await pipe.exited).code).toBe(0);
    const ignored = spawnWithShim({ ...options, stdinMode: "ignore" });
    expect(ignored.child.stdin).toBeNull();
    expect((await ignored.exited).code).toBe(0);
  },
);
it.skipIf(process.platform === "win32")(
  "askpass は途中 EOF・過長・不一致で出力せず、再接続を拒否する",
  async () => {
    const dir = mkdtempSync("/tmp/ap-cli-");
    const token = "f".repeat(64);
    const launch = resolveAskpassLaunchSpec();
    const run = async () => {
      const child = spawn(launch.command, [launch.cliPath, dir], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (b) => {
        output += b;
      });
      child.stderr.on("data", (b) => {
        output += b;
      });
      const [code] = await once(child, "close");
      return { code, output };
    };
    try {
      for (const bytes of [
        [],
        [0, 0],
        [0, 0, 0, 3, 65],
        [0, 0, 0, 1, 66, 66],
        [0, 0, 4, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 1, 65],
      ]) {
        writeFileSync(join(dir, "t"), token, { mode: 0o600 });
        const socket = createServer((c) =>
          c.once("data", (line) => {
            expect(JSON.parse(line.toString())).toMatchObject({
              v: 1,
              token,
              pid: expect.any(Number),
            });
            expect(existsSync(join(dir, "t"))).toBe(false);
            c.end(Buffer.from(bytes));
          }),
        );
        socket.listen(join(dir, "s"));
        await once(socket, "listening");
        try {
          expect(await run()).toEqual(
            bytes.length === 5 && bytes[3] === 1
              ? { code: 0, output: "A" }
              : { code: 1, output: "" },
          );
        } finally {
          socket.close();
        }
      }
      expect(await run()).toEqual({ code: 1, output: "" });
      expect(existsSync(join(dir, "retry"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
