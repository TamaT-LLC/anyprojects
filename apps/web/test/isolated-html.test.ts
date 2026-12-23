import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it, vi } from "vitest";
import { htmlRenderMode, isolatedSrcdoc } from "../src/components/isolated-html.js";
import {
  consumeLocalWsTokenFromLocation,
  consumePairingTokenFromLocation,
} from "../src/remote-auth.js";
import {
  collectNodes,
  findOne,
  getText,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

describe("隔離 HTML の表示条件", () => {
  const safe = "file:///app/web/index.html?port=43120#thread";
  const desktop = { rendererSandboxed: true, htmlFrameGuarded: true };
  it("通知済みかつ sandbox 有効の場合のみクリック表示を許可する", () => {
    expect(htmlRenderMode(desktop, safe, safe)).toBe("click");
    for (const host of [
      undefined,
      {},
      { rendererSandboxed: true },
      { htmlFrameGuarded: true },
      { ...desktop, rendererSandboxed: false },
      { ...desktop, htmlFrameGuarded: false },
    ])
      expect(htmlRenderMode(host, safe, safe)).toBe("source-only");
  });
  it("URL と baseURI の片方でもトークンが残るか解析不能なら拒否する", () => {
    for (const value of [
      "file:///app/?token=",
      "https://localhost/?localToken=apl_test",
      "http://localhost/?x=1&%74oken=a&token=b",
      "bad",
      "",
    ]) {
      expect(htmlRenderMode(desktop, value, safe)).toBe("source-only");
      expect(htmlRenderMode(desktop, safe, value)).toBe("source-only");
    }
  });
  it("履歴の更新に失敗しても consume の戻り値に依存しない", () => {
    const history = {
      state: null,
      replaceState() {
        throw new Error("blocked");
      },
    };
    const location = { href: "file:///app/?localToken=apl_test&token=apd_test" };
    expect(consumeLocalWsTokenFromLocation(location, history)).toBe("apl_test");
    expect(consumePairingTokenFromLocation(location, history)).toBe("apd_test");
    expect(htmlRenderMode(desktop, location.href, safe)).toBe("source-only");
  });
  it("HTML より先に子 CSP を置く", () => {
    const html = '<script>void 0</script><base href="https://example.org/">';
    expect(isolatedSrcdoc(html)).toBe(
      `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'">${html}`,
    );
  });
  it("親 CSP は Web の Arena とモバイルで許可先を分ける", () => {
    for (const [app, sources] of Object.entries({
      web: "http://*.localhost:* http://localhost:* https://localhost:* http://127.0.0.1:* https://127.0.0.1:*",
      mobile: "'none'",
    })) {
      const index = readFileSync(new URL(`../../${app}/index.html`, import.meta.url), "utf8");
      expect(index).toContain(
        `http-equiv="Content-Security-Policy" content="frame-src ${sources}"`,
      );
    }
  });
});

async function buildFrame() {
  const renderer = "virtual:frame-renderer";
  const entry = "virtual:frame-entry";
  const source = `
    import { createSignal } from "solid-js";
    import { createElement, render } from "${renderer}";
    import { IsolatedHtmlFrame } from "/src/components/IsolatedHtmlFrame.tsx";
    export function mount(html) {
      const [id, setId] = createSignal("first");
      const root = createElement("div");
      const dispose = render(() => IsolatedHtmlFrame({ get id() { return id(); }, html, title: "test" }), root);
      return {root, dispose, setId};
    }
  `;
  const built = await build({
    root: resolve(import.meta.dirname, ".."),
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "frame-harness",
        resolveId(id) {
          if (id.endsWith(entry)) return `\0${entry}`;
          return id === renderer ? `\0${renderer}` : null;
        },
        load(id) {
          if (id === `\0${entry}`) return source;
          if (id === `\0${renderer}`) return universalRendererSource;
        },
      },
      solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
    ],
    build: { write: false, lib: { entry, formats: ["es"], fileName: "entry" } },
  });
  const output = Array.isArray(built) ? built[0] : built;
  const chunk = output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") throw new Error("隔離フレームをビルドできません");
  const { mount } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  );
  return mount as (html: string) => { root: TestNode; dispose(): void; setId(id: string): void };
}

it("クリック直前に再検査し、項目切替と2回目の load でフレームを破棄する", async () => {
  const mount = await buildFrame();
  const href = "file:///app/index.html";
  const page = { baseURI: href };
  const html = "<script>void 0</script>";
  vi.stubGlobal("window", {
    location: { href },
    anyprojectsDesktop: { rendererSandboxed: true, htmlFrameGuarded: true },
  });
  vi.stubGlobal("document", page);
  const { root, dispose, setId } = mount(html);
  try {
    const frames = () => collectNodes(root, (n) => n.tag === "iframe");
    const open = () => (findOne(root, (n) => n.tag === "button").props.onClick as () => void)();
    expect(getText(root)).toContain("WebRTC");
    expect(frames()).toHaveLength(0);
    open();
    const initial = findOne(root, (n) => n.tag === "iframe");
    expect(initial.props).toMatchObject({
      sandbox: "allow-scripts",
      referrerpolicy: "no-referrer",
      allow: "",
    });
    expect(initial).toHaveProperty("srcdoc", isolatedSrcdoc(html));
    setId("second");
    expect(frames()).toHaveLength(0);
    open();
    const load = findOne(root, (n) => n.tag === "iframe").props.onLoad as () => void;
    load();
    expect(frames()).toHaveLength(1);
    load();
    expect(frames()).toHaveLength(0);
    expect(getText(root)).toBe(html);
    setId("third");
    page.baseURI += "?localToken=apl_test";
    open();
    expect(frames()).toHaveLength(0);
    expect(getText(root)).toBe(html);
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});
