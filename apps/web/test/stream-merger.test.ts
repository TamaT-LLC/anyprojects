import { describe, expect, it } from "vitest";
import { computeStreamAppend } from "../src/index.js";

describe("Zero-Flicker Stream Merger", () => {
  it("merges overlapping stream offsets idempotently and drops post-complete frames", () => {
    const streamingMsg = {
      kind: "message" as const,
      id: "m1",
      threadId: "t1",
      turnId: "turn1",
      role: "assistant" as const,
      status: "streaming" as const,
      text: "Hello ",
    };

    expect(computeStreamAppend(streamingMsg, 3, "lo world")).toEqual({
      action: "append",
      suffix: "world",
    });

    expect(computeStreamAppend(streamingMsg, 10, "future")).toEqual({
      action: "resubscribe",
    });

    expect(
      computeStreamAppend({ ...streamingMsg, status: "complete" }, 6, "more"),
    ).toEqual({ action: "noop" });
  });
});
