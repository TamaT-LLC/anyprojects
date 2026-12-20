import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildUiMap, mapIndex } from "../src/ui-map.js";

const root = new URL("../../../", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");
const source = read(mapIndex);
const spec = "verification/bombadil/web.spec.ts";
const items = [
  ...readdirSync(new URL("verification/feature-map/", root))
    .filter((file) => file.endsWith(".md"))
    .map((file) => ({ id: file, title: file, reportPath: `verification/feature-map/${file}` })),
  {
    id: spec,
    title: spec,
    sourcePath: spec,
    properties: Array.from(read(spec).matchAll(/^export const (\w+)/gm), (m) => m[1] ?? ""),
  },
];
describe("verification UI map", () => {
  it("resolves the documented screens, transitions and property references", () => {
    const map = buildUiMap(source, items);
    expect(map.screens.size).toBe(16);
    expect(map.transitions).toHaveLength(19);
    expect(map.transitions).toContainEqual({ from: "Tasks", action: "Conversation", to: "Chat" });
    for (const screen of map.screens.values()) {
      expect(screen.document, screen.name).toBeDefined();
      if (!["Verify", "Settings"].includes(screen.name))
        expect(screen.property, screen.name).toBeTruthy();
    }
  });
  it("only links catalogued documents and properties and skips dangling edges", () => {
    const map = buildUiMap(
      source
        .replaceAll("\n", "\r\n")
        .replace("| Tasks | Conversation | Chat |", "| Tasks | Conversation | Unknown |"),
      [],
    );
    expect(map.screens.get("Tasks")?.document).toBeUndefined();
    expect(map.screens.get("Tasks")?.property).toBeUndefined();
    expect(map.transitions.some((t) => t.to === "Unknown")).toBe(false);
    expect(map.transitions.length).toBe(18);
  });
  it("does not infer screens from unrelated Markdown", () => {
    expect(buildUiMap("# Old README\n| From | Action | To |", items).screens.size).toBe(0);
  });
});
