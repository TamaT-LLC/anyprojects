import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { buildUiMap, japaneseReport, mapIndex } from "../src/ui-map.js";
import { buildVerificationPanel } from "./formal-verification-harness.js";

const webRoot = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(webRoot, "../..", path), "utf8");
const jaIndex = mapIndex.replace("feature-map/", "feature-map/ja/");
const spec = "verification/bombadil/web.spec.ts";
const folder = "verification/feature-map/";
const items = readdirSync(resolve(webRoot, "../..", folder))
  .filter((f) => f.endsWith(".md"))
  .map((f) => ({ id: f, title: f, reportPath: folder + f }));
it("両言語の全画面・遷移・文書・検査項目が一致する", () => {
  const catalog = [
    ...items,
    {
      id: spec,
      title: spec,
      sourcePath: spec,
      properties: Array.from(read(spec).matchAll(/^export const (\w+)/gm), (m) => m[1] ?? ""),
    },
  ];
  expect(items).toHaveLength(13);
  for (const { id, reportPath } of items) {
    expect(read(reportPath).startsWith(`English | [日本語](./ja/${id})`)).toBe(true);
    expect(read(`${folder}ja/${id}`).startsWith(`[English](../${id}) | 日本語`)).toBe(true);
  }
  function snapshot(file: string) {
    const map = buildUiMap(read(file), catalog);
    expect(map.screens.size).toBe(18);
    expect(map.transitions).toHaveLength(24);
    const screens = Array.from(map.screens.values());
    for (const s of screens) {
      expect(s.document).toBeDefined();
      if (s.document?.id !== "README.md" || s.selector === "#ap-left")
        expect(s.property).toBeTruthy();
    }
    return [
      screens.map((s) => [s.selector, s.document?.id, s.property]),
      map.transitions.map((t) => [
        map.screens.get(t.from)?.selector,
        map.screens.get(t.to)?.selector,
      ]),
    ];
  }
  expect(snapshot(jaIndex)).toEqual(snapshot(mapIndex));
});
it("生成レポートの定型行だけを訳し Lean の式と定理名を保つ", () => {
  const tla = japaneseReport(read("verification/tla/turn-outbox-recovery/out/report.md"));
  expect(tla).toContain("289 個の状態と 690 件の遷移");
  expect(tla).toContain("省略しています");
  expect(tla).toContain("## 成立する規則");
  const file = read("verification/lean/out/stream-sync/report.md");
  const ja = japaneseReport(file);
  for (const word of [
    "ファイル：",
    "モジュール：",
    "補題は全",
    "証明ブロック",
    "## 公理",
    "## 証明目標",
    "タクティク：",
    "証明は完了",
  ])
    expect(ja).toContain(word);
  expect(ja.match(/`[^`\n]+`/g)).toEqual(file.match(/`[^`\n]+`/g));
});
it("Verify を開いたまま画面マップと文書の言語を往復する", async () => {
  const mount = await buildVerificationPanel();
  const panel = mount({ [mapIndex]: read(mapIndex), [jaIndex]: read(jaIndex) });
  try {
    await vi.waitFor(() => expect(panel.text()).toContain("Expand a project"));
    panel.setLocalePreference("ja");
    await vi.waitFor(() => expect(panel.text()).toContain("プロジェクトを展開"));
    panel.documents();
    expect(panel.text()).toContain("機能一覧");
    expect(panel.text()).toContain("### 画面一覧");
    panel.setLocalePreference("en");
    await vi.waitFor(() => expect(panel.text()).toContain("### UI screens"));
    expect(panel.text()).toContain("Feature Map");
  } finally {
    panel.dispose();
  }
}, 15000);
