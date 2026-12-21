import { createHmac, randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { ServerHandshake } from "./ipc-auth.js";

it.each(["control", "mcp"] as const)(
  "%s ではチャネルと送信側を区別し、サーバー証明の折り返しを拒否する",
  (channel) => {
    const key = randomBytes(32);
    const frames: string[] = [];
    const auth = new ServerHandshake({
      channel,
      lookup: () => key,
      write: (line) => frames.push(line),
      expire: () => {
        throw new Error("timeout");
      },
    });
    try {
      const cn = randomBytes(16);
      expect(
        auth.receive(
          JSON.stringify({ kind: "auth.hello", v: 2, keyId: "id", cn: cn.toString("hex") }),
        ),
      ).toBe("pending");
      const { sn, sp } = JSON.parse(frames[0] ?? "");
      const expected = createHmac("sha256", key)
        .update(
          Buffer.concat([Buffer.from("AP-S:"), Buffer.from(channel), cn, Buffer.from(sn, "hex")]),
        )
        .digest("hex");
      expect(sp).toBe(expected);
      expect(auth.receive(JSON.stringify({ kind: "auth.prove", v: 2, cp: sp }))).toBe("denied");
      expect(frames).toHaveLength(1);
    } finally {
      auth.close();
    }
  },
);
