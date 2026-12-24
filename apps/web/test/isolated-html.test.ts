import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { createSurfaceReceiver, type SurfaceMessage } from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it, vi } from "vitest";
import {
  htmlRenderMode,
  isolatedSrcdoc,
  surfaceBridgeScript,
} from "../src/components/isolated-html.js";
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
    import { HtmlArtifactCard } from "/src/components/HtmlArtifactCard.tsx";
    export function card(id,request,broken) {
      const root = createElement("div");
      const artifact={id,title:"Chart",untrusted:true,byteLength:5};
      const dispose = render(() => HtmlArtifactCard({get artifact(){ if(broken) throw new Error(); return artifact; },request,ready:true}),root);
      return {root,dispose};
    }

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
  const { mount, card } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  );
  return {
    mount: mount as (html: string) => { root: TestNode; dispose(): void; setId(id: string): void },
    card: card as (
      id: string,
      request: () => Promise<string>,
      broken?: boolean,
    ) => { root: TestNode; dispose(): void },
  };
}

it("クリック直前に再検査し、項目切替と2回目の load でフレームを破棄する", async () => {
  const { mount } = await buildFrame();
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

it("カードの実行許可、異常終了、操作、同時数、可視性、高さの境界を守る", async () => {
  const { card } = await buildFrame();
  const href = "file:///app/index.html";
  const page = {
    baseURI: href,
    body: {},
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const listeners = new Set<(event: unknown) => void>();
  const storage = new Map<string, string>();
  const clipboard = { writeText: vi.fn(async () => {}) };
  const desktop = { rendererSandboxed: true, htmlFrameGuarded: false };
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", {
    location: { href },
    anyprojectsDesktop: desktop,
    addEventListener: (_: string, fn: (e: unknown) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: unknown) => void) => listeners.delete(fn),
  });
  vi.stubGlobal("navigator", { clipboard });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => storage.get(k),
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  let now = 0;
  vi.stubGlobal("performance", { now: () => now });
  let nextFrame = 0;
  const scheduled = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    scheduled.set(++nextFrame, fn);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => scheduled.delete(id));
  const tick = (time: number) => {
    now = time;
    const callbacks = [...scheduled.values()];
    scheduled.clear();
    for (const callback of callbacks) callback(now);
  };
  const observers = new Map<TestNode, (entries: { isIntersecting: boolean }[]) => void>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(target: TestNode) {
        observers.set(target, this.callback);
        this.callback([{ isIntersecting: true }]);
      }
      disconnect() {}
    },
  );
  const body = "<b>Hello</b>";
  const cards: ReturnType<typeof card>[] = [];
  const open = async (id: string, broken = false) => {
    const mounted = card(id, async () => body, broken);
    cards.push(mounted);
    await Promise.resolve();
    return mounted.root;
  };
  const frames = (root: TestNode) => collectNodes(root, (n) => n.tag === "iframe");
  const click = (root: TestNode, label: string) =>
    (
      findOne(root, (n) => n.tag === "button" && getText(n) === label).props.onClick as () => void
    )();
  try {
    const source = await open("web");
    expect(getText(source)).toContain("Only the HTML source");
    expect(getText(source)).toContain(body);
    expect(getText(source)).not.toContain("Show preview");
    expect(frames(source)).toHaveLength(0);
    await click(source, "Copy HTML");
    expect(clipboard.writeText).toHaveBeenCalledWith(body);
    expect(getText(source)).toContain("Copied");
    desktop.htmlFrameGuarded = true;
    storage.set("anyprojects.html.loading.first", "1");
    const first = await open("first");
    expect(getText(first)).toContain("untrusted");
    expect(getText(first)).toContain("WebRTC");
    expect(getText(first)).toContain("did not finish");
    expect(frames(first)).toHaveLength(0);
    click(first, "Retry preview");
    expect([...storage.values()]).toEqual(["1"]);
    const frame = findOne(first, (n) => n.tag === "iframe");
    expect(frame.props.sandbox).toBe("allow-scripts");
    (frame.props.onLoad as () => void)();
    expect(storage.size).toBe(0);
    expect(collectNodes(first, (n) => n.tag === "dialog" && "open" in n.props)).toHaveLength(0);
    const panel = findOne(first, (n) => n.props["data-html-artifact"] === "first");
    expect(panel.props.role).toBe("group");
    expect(panel.props.tabindex).toBe("-1");
    expect(page.addEventListener).not.toHaveBeenCalled();
    const expandButton = findOne(panel, (n) => n.tag === "button" && getText(n) === "Expand");
    const focus = vi.fn();
    Object.assign(expandButton, { focus });
    Object.assign(panel, { offsetHeight: 400 });
    click(first, "Expand");
    expect(panel.props).toMatchObject({ role: "dialog", "aria-modal": "true" });
    expect(frames(first)[0]).toBe(frame);
    expect(focus).toHaveBeenCalledOnce();
    expect(page.addEventListener).toHaveBeenCalledWith("keydown", expect.any(Function), true);
    const keydown = page.addEventListener.mock.calls[0]?.[1];
    const escapeKey = {
      key: "Escape",
      target: page.body,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    keydown({ ...escapeKey, isComposing: true });
    expect(panel.props.role).toBe("dialog");
    keydown(escapeKey);
    expect(escapeKey.preventDefault).toHaveBeenCalledOnce();
    expect(escapeKey.stopPropagation).toHaveBeenCalledOnce();
    expect(page.removeEventListener).toHaveBeenCalledWith("keydown", keydown, true);
    expect(panel.props.role).toBe("group");
    expect(panel.props["aria-modal"]).toBeUndefined();
    expect(focus).toHaveBeenCalledTimes(2);
    click(first, "Expand");
    click(first, "Close");
    expect(page.removeEventListener).toHaveBeenCalledTimes(2);
    expect(frames(first)[0]).toBe(frame);
    const sender = {};
    Object.assign(frame, { contentWindow: sender });
    const height = () => (frame.props.style as { height: string }).height;
    const report = (value: number, origin = "null", source = sender) => {
      for (const fn of listeners)
        fn({ origin, source, data: { type: "anyprojects.html.height", height: value } });
    };
    report(10, "https://invalid.example");
    report(10, "null", {});
    report(Number.NaN);
    expect(height()).toBe("240px");
    report(10);
    expect(height()).toBe("120px");
    report(310);
    report(335.1);
    expect(scheduled.size).toBe(1);
    tick(249);
    expect(height()).toBe("120px");
    tick(250);
    expect(height()).toBe("336px");
    expect(scheduled.size).toBe(0);
    report(3000);
    tick(499);
    expect(height()).toBe("336px");
    tick(500);
    expect(height()).toBe("640px");
    report(200);
    expect(scheduled.size).toBe(1);
    click(first, "Reload preview");
    expect(scheduled.size).toBe(0);
    expect(frames(first)[0]).not.toBe(frame);
    click(first, "Source");
    expect(frames(first)).toHaveLength(0);
    expect(storage.size).toBe(0);
    click(first, "Show preview");
    const second = await open("second");
    const third = await open("third");
    expect(frames(second)).toHaveLength(0);
    click(second, "Show preview");
    click(third, "Show preview");
    expect([first, second, third].map((n) => frames(n).length)).toEqual([0, 1, 1]);
    const observe = observers.get(
      findOne(second, (n) => n.props["data-html-artifact"] === "second"),
    );
    observe?.([{ isIntersecting: false }]);
    observe?.([{ isIntersecting: true }]);
    expect(frames(second)).toHaveLength(0);
    expect(getText(await open("broken", true))).toContain("Could not display this HTML card");
    expect(frames(third)).toHaveLength(1);
    click(third, "Stop preview");
    expect(frames(third)).toHaveLength(0);
    expect(storage.size).toBe(0);
    expect(listeners.size).toBe(0);
    page.baseURI += "?token=secret";
    click(first, "Show preview");
    expect(frames(first)).toHaveLength(0);
    click(first, "Expand");
  } finally {
    for (const c of cards) c.dispose();
    vi.unstubAllGlobals();
  }
  expect(page.removeEventListener.mock.calls).toEqual(page.addEventListener.mock.calls);
});

it("操作画面は送信元、opaque origin、世代と順序を検証し、ready は状態だけを返す", async () => {
  const { createSurfaceBridge } = await import("../src/components/isolated-html.js");
  const source = { postMessage: vi.fn() };
  const frame = { contentWindow: source } as unknown as HTMLIFrameElement;
  let locked = false;
  const draft = vi.fn(),
    requestSubmit = vi.fn();
  const receive = createSurfaceBridge(
    frame,
    "token",
    {
      readOnly: () => locked,
      values: () => ({ x: "restore" }),
      draft,
      invalidDraft: vi.fn(),
      requestSubmit,
      stop: vi.fn(),
    },
    vi.fn(),
  );
  const send = (seq: number, type: string, fields: object = {}, override: object = {}) =>
    receive({
      source,
      origin: "null",
      data: { v: 1, token: "token", seq, type, ...fields },
      ...override,
    } as unknown as MessageEvent);
  send(1, "init");
  send(1, "ready", {}, { source: {} });
  send(1, "ready", {}, { origin: "https://example.org" });
  send(1, "ready", { token: "bad" });
  expect(source.postMessage).not.toHaveBeenCalled();
  send(1, "ready");
  send(2, "ready");
  send(3, "state", { values: {}, readOnly: false });
  expect(source.postMessage).toHaveBeenCalledTimes(1);
  expect(source.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ type: "state", values: { x: "restore" } }),
    "*",
  );
  expect(requestSubmit).not.toHaveBeenCalled();
  send(4, "draft", { values: { x: "ok" } });
  send(4, "draft", { values: { x: "duplicate" } });
  send(5, "requestSubmit");
  locked = true;
  send(6, "draft", { values: { x: "locked" } });
  send(7, "requestSubmit");
  expect(draft).toHaveBeenCalledExactlyOnceWith({ x: "ok" });
  expect(requestSubmit).toHaveBeenCalledTimes(1);

  locked = false;
  const finished = vi.fn();
  receive.flushDraft(finished);
  expect(source.postMessage).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "ready", seq: 2 }),
    "*",
  );
  send(8, "ready", { flushSeq: 1 });
  send(9, "ready");
  send(10, "requestSubmit");
  expect(finished).not.toHaveBeenCalled();
  send(11, "draft", { values: { x: "last" } });
  expect(draft).toHaveBeenLastCalledWith({ x: "last" });
  send(12, "ready", { flushSeq: 2 });
  send(13, "ready", { flushSeq: 2 });
  expect(finished).toHaveBeenCalledExactlyOnceWith(true);
  expect(requestSubmit).toHaveBeenCalledTimes(1);
  receive.flushDraft(finished);
  receive.cancel();
  send(14, "ready", { flushSeq: 3 });
  expect(finished).toHaveBeenCalledTimes(1);
});

it.each(["requestSubmit", "idle", "blur", "stop"] as const)(
  "60 Hz の入力と高さ通知が重なっても末尾だけを一度届ける (%s)",
  (end) => {
    let now = 0;
    let resize = () => {};
    const listeners = new Map<string, (event?: unknown) => void>();
    const frames: (() => void)[] = [];
    const messages: SurfaceMessage[] = [];
    const accept = createSurfaceReceiver("test");
    const parent = {
      postMessage(data: unknown) {
        const accepted = accept(structuredClone(data), now);
        if (accepted) messages.push(accepted);
      },
    };
    const child = {} as { anyprojects: { draft(values: object): void; requestSubmit(): void } };
    const document = { body: { scrollHeight: 0 } };
    runInNewContext(surfaceBridgeScript("test").slice(8, -9), {
      window: child,
      parent,
      document,
      TextEncoder,
      structuredClone,
      CustomEvent,
      dispatchEvent: vi.fn(),
      performance: { now: () => now },
      requestAnimationFrame: (cb: () => void) => frames.push(cb),
      addEventListener: (type: string, cb: () => void) => listeners.set(type, cb),
      ResizeObserver: class {
        constructor(cb: () => void) {
          resize = cb;
        }
        observe() {}
      },
    });
    listeners.get("DOMContentLoaded")?.();
    listeners.get("message")?.({
      source: parent,
      data: { v: 1, token: "test", seq: 1, type: "state", values: {}, readOnly: false },
    });
    const advance = () => {
      now += 1000 / 60;
      for (const cb of frames.splice(0)) cb();
    };
    for (let i = 1; i <= 60; i++) {
      advance();
      document.body.scrollHeight = i;
      resize();
      child.anyprojects.draft({ i });
    }
    if (end === "requestSubmit") {
      child.anyprojects.requestSubmit();
      expect(messages.slice(-2)).toMatchObject([
        { type: "draft", values: { i: 60 } },
        { type: "requestSubmit" },
      ]);
    } else if (end === "stop") {
      listeners.get("message")?.({
        source: parent,
        data: { v: 1, token: "test", type: "ready", seq: 2 },
      });
      expect(messages.slice(-2)).toMatchObject([
        { type: "draft", values: { i: 60 } },
        { type: "ready", flushSeq: 2 },
      ]);
    } else if (end === "blur") {
      listeners.get("blur")?.();
      expect(messages.at(-1)).toMatchObject({ type: "draft", values: { i: 60 } });
    }
    for (let i = 0; i < 20; i++) advance();
    const drafts = messages.filter((m) => m.type === "draft");
    expect(drafts.length).toBeLessThan(30);
    expect(drafts.filter((m) => m.values["i"] === 60)).toHaveLength(1);
    expect(messages.filter((m) => m.type === "resize").at(-1)?.height).toBe(76);
    expect(messages.filter((m) => m.type === "requestSubmit")).toHaveLength(
      end === "requestSubmit" ? 1 : 0,
    );
  },
);
