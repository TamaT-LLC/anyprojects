import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { decodeLabel, parseDiagram } from "../src/mermaid-diagram.js";

function load(path: string) {
  return parseDiagram(
    readFileSync(resolve(import.meta.dirname, "../../../verification", path), "utf8"),
  );
}
it("状態図の凡例、初期矢印と全遷移を描画する", () => {
  const g = load("tla/turn-outbox-recovery/out/chart.mmd");
  expect(g.title).toContain("権限確認・質問応答");
  expect(g.legend).toHaveLength(4);
  expect(g.nodes).toHaveLength(16);
  expect(g.edges).toHaveLength(51);
  expect(g.edges.every((e) => e.d.startsWith("M") && !e.d.includes("NaN"))).toBe(true);
  expect(g.nodes[0]?.label).toBe("待機中");
});
it("証明木と補題グループの日本語を復元する", () => {
  const g = load("lean/out/turn-contract/proof.mmd");
  expect(g.title).toContain("ターン契約");
  expect(g.nodes).toHaveLength(12);
  expect(g.edges).toHaveLength(11);
  expect(g.nodes[0]?.label).toContain("\n");
  expect(g.edges[0]?.label).toBe("終端不可逆");
  expect(load("lean/out/turn-contract/lemmas.mmd").nodes[0]?.group).toContain("ターン");
  expect(decodeLabel("#12479;<br/>#55296;#1114112;")).toBe("タ\n��");
});
it("LR、各形状、自己ループと強調線を扱う", () => {
  const g = parseDiagram(
    'flowchart LR\na["A"]\nb("B")\nc{{"C"}}\nd(("D"))\ne(["E"])\na ==>|"go"| b\nb -.-> b',
  );
  expect(g.nodes).toHaveLength(5);
  expect(g.edges).toHaveLength(2);
  expect(g.nodes[1]?.x).toBeGreaterThan(g.nodes[0]?.x ?? 0);
});

it("初期矢印の対象を各階層で一度だけ配置する", () => {
  const g = load("tla/turn-outbox-recovery/out/chart.mmd");
  expect(new Set(g.nodes.map((n) => n.id)).size).toBe(g.nodes.length);
  for (const rank of new Set(g.nodes.map((n) => n.rank))) {
    const row = g.nodes.filter((n) => n.rank === rank);
    expect(row.map((n) => n.order).sort((a, b) => a - b)).toEqual(row.map((_, index) => index));
  }
  const start = g.nodes.find((n) => n.id === "s0");
  expect(start?.x).toBe(g.width / 2);
});
it("終端への矢印とラベルを残す", () => {
  const g = parseDiagram("stateDiagram-v2\ns0: 完了\n[*] --> s0\ns0 --> [*]: 終了");
  expect(g.edges[1]).toMatchObject({
    from: "s0",
    to: "[*]",
    label: "終了",
    d: expect.stringMatching(/^M/),
  });
});

it("辺上にインライン定義されたノードとラベルを展開する", () => {
  const g = parseDiagram('flowchart LR\nA["Input"] -->|"parse"| B["Parse"]\nB --> C["Render"]');
  expect(g.complete).toBe(true);
  expect(g.nodes.map((n) => [n.id, n.label])).toEqual([
    ["A", "Input"],
    ["B", "Parse"],
    ["C", "Render"],
  ]);
  expect(g.edges).toHaveLength(2);
  expect(g.edges[0]?.label).toBe("parse");
});

it("ひし形ノード、無向リンク、連結エッジを完全解析し、未対応構文では complete: false を返す", () => {
  const g = parseDiagram(
    "flowchart TD\nA[Start] --> B{Decision} -->|yes| C(Done)\nB --- D([Alt])\nD -.- E((End))",
  );
  expect(g.complete).toBe(true);
  expect(g.unparsedLines).toBe(0);
  expect(g.nodes.find((n) => n.id === "B")).toMatchObject({ label: "Decision", shape: "{" });
  expect(g.edges.map((e) => [e.from, e.style, e.to, e.label])).toEqual([
    ["A", "-->", "B", ""],
    ["B", "-->", "C", "yes"],
    ["B", "---", "D", ""],
    ["D", "-.-", "E", ""],
  ]);

  const seq = parseDiagram("sequenceDiagram\nAlice->>Bob: Hello");
  expect(seq.complete).toBe(false);
  expect(seq.nodes).toHaveLength(0);

  const partial = parseDiagram("flowchart TD\nA --> B\nunknownDirective foo bar");
  expect(partial.complete).toBe(false);
  expect(partial.unparsedLines).toBe(1);
  expect(partial.nodes).toHaveLength(2);

  // Verify bundled TLA+ and Lean charts remain complete: true
  expect(load("tla/turn-outbox-recovery/out/chart.mmd").complete).toBe(true);
  expect(load("lean/out/turn-contract/proof.mmd").complete).toBe(true);
});

it("インライン :::className 付与を正しく扱い、不正な重複 ::: は unparsed 扱いにする", () => {
  const g1 = parseDiagram('flowchart LR\nA:::blue --> B["End"]:::teal');
  expect(g1.complete).toBe(true);
  expect(g1.nodes.find((n) => n.id === "A")).toMatchObject({
    label: "A",
    color: "var(--accent-fg)",
  });
  expect(g1.nodes.find((n) => n.id === "B")).toMatchObject({
    label: "End",
    color: "var(--success-fg)",
  });
  expect(g1.edges).toHaveLength(1);

  const g2 = parseDiagram('flowchart TD\nA["Node"]:::orange\nA:::teal');
  expect(g2.complete).toBe(true);
  expect(g2.nodes).toHaveLength(1);
  expect(g2.nodes[0]).toMatchObject({ id: "A", label: "Node", color: "var(--success-fg)" });

  const g3 = parseDiagram("stateDiagram-v2\nA --> B:::closed: done");
  expect(g3.complete).toBe(true);
  expect(g3.nodes.find((n) => n.id === "B")).toMatchObject({
    label: "B",
    color: "var(--success-fg)",
  });
  expect(g3.edges[0]).toMatchObject({ from: "A", to: "B", label: "done" });

  const invalid = parseDiagram("flowchart TD\nA:::foo:::bar --> B");
  expect(invalid.complete).toBe(false);
  expect(invalid.unparsedLines).toBeGreaterThan(0);
});

it("単一行の長大な連結エッジでも上限 500 ノード / 2000 辺を強制し O(V+E) で完了する", () => {
  const chain = `flowchart LR\n${Array.from({ length: 2501 }, (_, i) => `N${i}`).join(" --> ")}`;
  const start = performance.now();
  const g = parseDiagram(chain);
  const elapsedMs = performance.now() - start;
  expect(g.nodes.length).toBeLessThanOrEqual(500);
  expect(g.edges.length).toBeLessThanOrEqual(2000);
  expect(g.complete).toBe(false);
  expect(elapsedMs).toBeLessThan(200);
});
