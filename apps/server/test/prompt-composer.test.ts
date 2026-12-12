import { deriveEngineCaps } from "@anyprojects/acp-adapters";
import { describe, expect, it } from "vitest";
import { composeTurnPrompt } from "../src/index.js";

describe("PromptComposer", () => {
  it("injects preamble only when contract/context versions advance", () => {
    const caps = deriveEngineCaps("grok", { protocolVersion: 1 });
    const first = composeTurnPrompt({
      role: "worker",
      caps,
      contractVersion: 1,
      contextVersion: 2,
      injected: null,
      contextSnapshotText: "Decision: use SQLite WAL.",
      inboxSummaryLines: [],
      userText: "Implement schema.",
    });
    expect(first.preamble).toContain("[Role Contract v1]");
    expect(first.preamble).toContain("[Shared Context v2]");

    const second = composeTurnPrompt({
      role: "worker",
      caps,
      contractVersion: 1,
      contextVersion: 2,
      injected: { contract: 1, context: 2 },
      contextSnapshotText: "Decision: use SQLite WAL.",
      inboxSummaryLines: [],
      userText: "Run tests.",
    });
    expect(second.preamble).toBeNull();
    expect(second.body).toBe("Run tests.");
  });
});
