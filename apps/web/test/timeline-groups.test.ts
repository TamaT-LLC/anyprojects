import type { TimelineItem, ToolCallItem } from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import { groupCompletedSteps } from "../src/timeline-groups.js";

function call(id: string, options: Partial<ToolCallItem> = {}): ToolCallItem {
  return {
    kind: "toolCall",
    id,
    threadId: "worker",
    turnId: "turn",
    acpToolCallId: id,
    toolName: "Bash",
    toolKind: "exec",
    inputSummary: id,
    status: "completed",
    outputBlobSha256: null,
    ...options,
  };
}
function group(items: TimelineItem[]) {
  return groupCompletedSteps(
    items.map((i) => i.id),
    Object.fromEntries(items.map((item) => [item.id, item])),
  );
}
describe("Chat activity", () => {
  it("collapses only adjacent completed steps belonging to one run, in timeline order", () => {
    const first = [call("a"), call("b"), call("c")];
    const last = [call("e", { turnId: "other" }), call("f", { turnId: "other" })];
    const summary = group([...first, call("d", { threadId: "other" }), ...last]);
    expect(summary.visible).toEqual(["a", "d", "e"]);
    expect(summary.groups.get("a")).toEqual(first);
    expect(summary.groups.get("e")).toEqual(last);
  });
  it("keeps turns distinct within the same thread", () => {
    const first = [call("a"), call("b")];
    const next = [call("c", { turnId: "next" }), call("d", { turnId: "next" })];
    const summary = group([...first, ...next]);
    expect(summary.visible).toEqual(["a", "c"]);
    expect(summary.groups.get("a")).toEqual(first);
    expect(summary.groups.get("c")).toEqual(next);
  });
  it.each(["failed", "cancelled", "running"] as const)("keeps a %s step visible", (status) => {
    const summary = group([call("a"), call("b"), call("alert", { status }), call("d"), call("e")]);
    expect(summary.visible).toEqual(["a", "alert", "d"]);
    expect(summary.groups.get("alert")).toBeUndefined();
  });
  it("preserves message identity, gaps and ordering without reading streaming text", () => {
    const ids = ["a", "missing", "b", "stream", "c"];
    const message: TimelineItem = {
      id: "stream",
      kind: "message",
      threadId: "worker",
      turnId: "turn",
      role: "assistant",
      status: "streaming",
      get text(): string {
        throw new Error("The view must not read the message body");
      },
    };
    const result = groupCompletedSteps(ids, {
      a: call("a"),
      b: call("b"),
      stream: message,
      c: call("c"),
    });
    expect(result.visible).toEqual(ids);
    expect(result.groups.size).toBe(0);
  });
});
