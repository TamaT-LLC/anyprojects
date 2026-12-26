import { resolve } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";

it("本番エントリの静的依存に Three.js と VRM を含めない", async () => {
  const root = resolve(import.meta.dirname, "..");
  const result = await build({
    root,
    configFile: resolve(root, "vite.config.ts"),
    mode: "production",
    logLevel: "silent",
    build: { write: false },
  });
  const output = Array.isArray(result) ? result[0] : result;
  if (!output || !("output" in output)) throw new Error("本番チャンクを取得できません");
  const chunks = new Map(
    output.output.filter((c) => c.type === "chunk").map((c) => [c.fileName, c]),
  );
  const entries = [...chunks.keys()].filter((name) => /^assets\/index-.*\.js$/.test(name));
  expect(entries.length).toBeGreaterThan(0);
  const seen = new Set<string>();
  function check(name: string) {
    if (seen.has(name)) return;
    seen.add(name);
    const chunk = chunks.get(name);
    if (!chunk) return;
    expect(
      chunk.moduleIds.filter((id) => /node_modules\/(three\/|@pixiv\/three-vrm)/.test(id)),
    ).toEqual([]);
    expect(chunk.code.includes("VRMHumanBoneName")).toBe(false);
    for (const dependency of chunk.imports) check(dependency);
  }
  entries.forEach(check);
  expect(
    [...chunks.keys()].some((name) => name.includes("vrm-stage-runtime") && !seen.has(name)),
  ).toBe(true);
}, 60000);
