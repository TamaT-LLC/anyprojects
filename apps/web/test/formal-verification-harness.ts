import { resolve } from "node:path";
import type { FormalVerificationCatalog } from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { mapIndex } from "../src/ui-map.js";
import type { StartVerificationOnboarding } from "../src/verification-onboarding.js";

type TestCatalog = Omit<FormalVerificationCatalog, "repoId" | "source">;

export async function buildVerificationPanel() {
  const webRoot = resolve(import.meta.dirname, "..");
  const jaIndex = mapIndex.replace("feature-map/", "feature-map/ja/");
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
              import { Suspense } from "solid-js";
              import { render, createComponent, createElement } from "virtual:fv-universal";
              import { FormalVerificationPanel } from ${JSON.stringify(resolve(webRoot, "src/components/FormalVerificationPanel.tsx"))};
              import { setLocalePreference } from ${JSON.stringify(resolve(webRoot, "src/i18n/index.ts"))};

              export function mount(files, options = {}) {
                setLocalePreference("en");
                const root = createElement("div");
                const ui = [{
                  id: "index",
                  reportPath: ${JSON.stringify(mapIndex)},
                  reportJaPath: ${JSON.stringify(jaIndex)},
                  title: "Feature Map",
                  titleJa: "機能一覧",
                }];
                const catalog = options.catalog ?? { hasHarness: true, tla: [], lean: [], boundaries: [], ui };
                let fallbacks = 0;
                const repos = options.secondCatalog ? ["r", "other"] : ["r"];
                const dispose = render(() => createComponent(Suspense, {
                  get fallback() { fallbacks++; return "Suspense fallback"; },
                  get children() {
                    return createComponent(FormalVerificationPanel, {
                      repositories: options.noRepo ? [] : repos.map(id => ({id, rootPath: "/" + id})),
                      workers: [{ repoId: "r", threadId: "w", title: "Test" }],
                      onStartOnboarding: options.start,
                      onOpenSettings: options.settings,
                      onboardingDisabledReason: options.reason,
                      connected: options.connected ?? true,
                      request: async (target, path) => {
                        if (path) return { t: "verificationArtifact", path, content: files[path] };
                        const data = target.repoId === "other" ? options.secondCatalog : catalog;
                        return { t: "verificationCatalog", catalog: {...data, ...target, source: target.threadId ? "worker" : "main"} };
                      },
                    });
                  },
                }), root);
                const text = n => n.text + n.children.map(text).join("");
                const nodes = n => [n, ...n.children.flatMap(nodes)];
                return {
                  dispose,
                  fallbacks: () => fallbacks,
                  repository: value => nodes(root).find(n => "data-verification-repository" in n.props).props.onChange({currentTarget:{value}}),
                  setLocalePreference,
                  text: () => text(root),
                  find: (attr, value) => nodes(root).find(n => n.props[attr] === value)?.props,
                  source: value => nodes(root).find(n => n.props["aria-label"] === "Verification source").props.onChange({currentTarget:{value}}),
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
    mount: (
      files: Record<string, string>,
      options?: {
        noRepo?: boolean;
        start?: StartVerificationOnboarding;
        settings?: () => void;
        reason?: string | undefined;
        catalog?: TestCatalog;
        secondCatalog?: TestCatalog;
        connected?: boolean;
      },
    ) => {
      find: (
        attr: string,
        value: string,
      ) => { onClick: () => void; disabled?: boolean; "aria-pressed"?: boolean } | undefined;
      source: (value: string) => void;
      repository: (value: string) => void;
      fallbacks: () => number;
      dispose: () => void;
      text: () => string;
      documents: () => void;
      setLocalePreference: (lang: string) => void;
    };
  };
  return mod.mount;
}
