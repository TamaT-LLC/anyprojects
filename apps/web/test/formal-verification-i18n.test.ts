import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { expect, it, vi } from "vitest";
import { buildUiMap, japaneseReport, mapIndex } from "../src/ui-map.js";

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
  expect(items).toHaveLength(12);
  for (const { id, reportPath } of items) {
    expect(read(reportPath).startsWith(`English | [日本語](./ja/${id})`)).toBe(true);
    expect(read(`${folder}ja/${id}`).startsWith(`[English](../${id}) | 日本語`)).toBe(true);
  }
  function snapshot(file: string) {
    const map = buildUiMap(read(file), catalog);
    expect(map.screens.size).toBe(16);
    expect(map.transitions).toHaveLength(19);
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
  const universalId = "\0test-fv-universal";
  const entryId = "\0test-fv-entry";
  const built = await build({
    root: webRoot,
    configFile: false,
    logLevel: "silent",
    resolve: {
      conditions: ["browser"],
    },
    plugins: [
      {
        name: "virtual-fv-test",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith("/Icon.js")) return "\0icon";
          if (id.endsWith("/MarkdownRenderer.js")) return "\0markdown";
          if (id === "virtual:fv-universal" || id.endsWith("virtual:fv-universal")) {
            return universalId;
          }
          if (id === "virtual:fv-entry" || id.endsWith("virtual:fv-entry")) {
            return entryId;
          }
          return null;
        },
        load(id) {
          if (id === "\0icon") return "export const Icon=()=>null";
          if (id === "\0markdown") return "export const MarkdownRenderer=p=>()=>p.text";
          if (id === universalId) {
            return `
                import { createRenderer } from "solid-js/universal";
                const renderer = createRenderer({
                  createElement(tag) { return { kind: "element", tag, props: {}, text: "", children: [], parent: null }; },
                  createTextNode(value) { return { kind: "text", props: {}, text: String(value), children: [], parent: null }; },
                  replaceText(node, value) { node.text = String(value); },
                  setProperty(node, name, value) { node.props[name] = value; },
                  insertNode(parent, node, anchor) {
                    if (node.parent) {
                      const prev = node.parent.children.indexOf(node);
                      if (prev >= 0) node.parent.children.splice(prev, 1);
                    }
                    node.parent = parent;
                    if (!anchor) { parent.children.push(node); return; }
                    const idx = parent.children.indexOf(anchor);
                    if (idx < 0) parent.children.push(node);
                    else parent.children.splice(idx, 0, node);
                  },
                  isTextNode(node) { return node.kind === "text"; },
                  removeNode(parent, node) {
                    const idx = parent.children.indexOf(node);
                    if (idx >= 0) parent.children.splice(idx, 1);
                    node.parent = null;
                  },
                  getParentNode(node) { return node.parent; },
                  getFirstChild(node) { return node.children[0] ?? null; },
                  getNextSibling(node) {
                    if (!node.parent) return null;
                    const idx = node.parent.children.indexOf(node);
                    return idx >= 0 ? (node.parent.children[idx + 1] ?? null) : null;
                  },
                });
                export const { render, effect, memo, createComponent, createElement, createTextNode, insertNode, insert, spread, setProp, mergeProps, use } = renderer;
              `;
          }
          if (id === entryId) {
            return `
              import { render, createComponent, createElement } from "virtual:fv-universal";
              import { FormalVerificationPanel } from ${JSON.stringify(resolve(webRoot, "src/components/FormalVerificationPanel.tsx"))};
              import { setLocalePreference } from ${JSON.stringify(resolve(webRoot, "src/i18n/index.ts"))};

              export function mount(files) {
                setLocalePreference("en");
                const root = createElement("div");
                const ui = [{
                  id: "index",
                  reportPath: ${JSON.stringify(mapIndex)},
                  reportJaPath: ${JSON.stringify(jaIndex)},
                  title: "Feature Map",
                  titleJa: "機能一覧",
                }];
                const catalog = { hasHarness: true, tla: [], lean: [], boundaries: [], ui };
                const dispose = render(() => createComponent(FormalVerificationPanel, {
                  repositories: [{ id: "r" }],
                  workers: [],
                  connected: true,
                  request: async (_, path) => path
                    ? { t: "verificationArtifact", path, content: files[path] }
                    : { t: "verificationCatalog", catalog },
                }), root);
                const text = n => n.text + n.children.map(text).join("");
                const nodes = n => [n, ...n.children.flatMap(nodes)];
                return {
                  dispose,
                  setLocalePreference,
                  text: () => text(root),
                  documents: () => nodes(root).find(n => n.tag === "button" && text(n) === "文書").props.onClick(),
                };
              }
            `;
          }
          return null;
        },
      },
      solidPlugin({ solid: { generate: "universal", moduleName: "virtual:fv-universal" } }),
    ],
    build: {
      write: false,
      minify: false,
      lib: { entry: "virtual:fv-entry", formats: ["es"], fileName: "entry" },
    },
  });
  const output = Array.isArray(built) ? built[0] : built;
  const chunk = output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") throw new Error("検証用バンドルがありません");
  const mod = (await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  )) as {
    mount: (files: Record<string, string>) => {
      dispose: () => void;
      text: () => string;
      documents: () => void;
      setLocalePreference: (lang: string) => void;
    };
  };
  const panel = mod.mount({ [mapIndex]: read(mapIndex), [jaIndex]: read(jaIndex) });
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
