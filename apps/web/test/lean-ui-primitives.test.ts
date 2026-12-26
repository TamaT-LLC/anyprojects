import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { beforeAll, expect, it, vi } from "vitest";
import { getText, type TestNode, universalRendererSource } from "./universal-renderer.js";

let render: (
  name: string,
  props?: Record<string, unknown>,
) => { node: TestNode; dispose: () => void; setOpen: (value: boolean) => void };
beforeAll(async () => {
  const entry = "virtual:lean-entry";
  const renderer = "virtual:lean-renderer";
  const result = await build({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "lean-harness",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith(entry)) return `\0${entry}`;
          if (id.endsWith(renderer)) return `\0${renderer}`;
          return null;
        },
        load(id) {
          if (id === `\0${renderer}`) return universalRendererSource;
          if (id === `\0${entry}`)
            return `
import * as ui from "/src/components/ui/index.ts";
import {createRoot,createSignal,createComponent} from "solid-js";
export function render(name,props={}) {
return createRoot((dispose)=>{
const [open,setOpen]=createSignal(props.open);
const node=createComponent(ui[name],name==="Dialog"?{...props,get open(){return open()}}:props);
return {node,setOpen,dispose};
});
}`;
          return null;
        },
      },
      solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
    ],
    build: { write: false, lib: { entry, formats: ["es"], fileName: "lean" } },
  });
  const output = Array.isArray(result) ? result[0] : result;
  const chunk = output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") throw new Error("テスト用バンドルがありません");
  ({ render } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  ));
});

it("Button は明示時のみ送信し、処理中は再入を防ぐ", async () => {
  let resolve!: () => void;
  const pending = new Promise<void>((done) => {
    resolve = done;
  });
  const onClick = vi.fn(() => pending);
  const { node } = render("Button", {
    singleClick: true,
    onClick,
    id: "save",
    class: "flex",
    "data-test": "save",
  });
  expect(node.props).toMatchObject({
    type: "button",
    id: "save",
    class: "ap-ui-button flex",
    "data-test": "save",
  });
  const click = node.props.onClick as (event: { detail: number }) => Promise<void>;
  const first = click({ detail: 1 });
  const repeated = { detail: 1, preventDefault: vi.fn() };
  await click(repeated);
  expect(repeated.preventDefault).toHaveBeenCalledOnce();
  expect(onClick).toHaveBeenCalledTimes(1);
  expect(node.props.disabled).toBe(true);
  resolve();
  await first;
  expect(node.props.disabled).toBe(false);
  expect(render("Button", { type: "submit" }).node.props.type).toBe("submit");
});

it("singleClick は同期の連続クリックを除外し、キーボード入力を許可する", async () => {
  const onClick = vi.fn();
  const { node } = render("Button", { singleClick: true, onClick });
  const click = node.props.onClick as (event: { detail: number }) => Promise<void>;
  await click({ detail: 1 });
  const double = { detail: 2, preventDefault: vi.fn() };
  await click(double);
  expect(double.preventDefault).toHaveBeenCalledOnce();
  expect(onClick).toHaveBeenCalledTimes(1);
  await click({ detail: 0 });
  expect(onClick).toHaveBeenCalledTimes(2);
});

it("Button は簡易イベントや引数なしでも無効時と連続クリックの操作を除外する", async () => {
  type Click = (event?: { detail: number }) => Promise<void>;
  const onClick = vi.fn();
  const disabled = render("Button", { disabled: true, onClick }).node.props.onClick as Click;
  const click = render("Button", { singleClick: true, onClick }).node.props.onClick as Click;
  await disabled();
  await disabled({ detail: 1 });
  await click({ detail: 2 });
  expect(onClick).not.toHaveBeenCalled();
  await click();
  expect(onClick).toHaveBeenCalledOnce();
});

it("submit は初回の既定動作を保ち、処理中と連続クリックの送信を取り消す", async () => {
  let done!: () => void;
  const pending = new Promise<void>((resolve) => {
    done = resolve;
  });
  const onClick = vi.fn(() => pending);
  const { node } = render("Button", { type: "submit", singleClick: true, onClick });
  const click = node.props.onClick as (event: {
    detail: number;
    preventDefault: () => void;
  }) => Promise<void>;
  const event = { detail: 1, preventDefault: vi.fn() };
  const first = click(event);
  expect(node.props.disabled).toBe(false);
  expect(event.preventDefault).not.toHaveBeenCalled();
  await click(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  done();
  await first;
  await click({ ...event, detail: 2 });
  expect(event.preventDefault).toHaveBeenCalledTimes(2);
  expect(onClick).toHaveBeenCalledOnce();
});

it("singleClick は失敗後に再試行できる", async () => {
  const onClick = vi.fn().mockRejectedValueOnce(new Error("失敗")).mockResolvedValueOnce(undefined);
  const { node } = render("Button", { singleClick: true, onClick });
  const click = node.props.onClick as (event: { detail: number }) => Promise<void>;
  await expect(click({ detail: 1 })).rejects.toThrow("失敗");
  expect(node.props.disabled).toBe(false);
  await click({ detail: 1 });
  expect(onClick).toHaveBeenCalledTimes(2);
});

it("Card は特権と出所を本文の外側に分離する", () => {
  for (const tone of ["default", "privileged", "untrusted"]) {
    expect(render("Card", { tone }).node.props).toMatchObject({
      "data-privileged": tone === "privileged",
      "data-untrusted": tone === "untrusted",
    });
  }
  const { node } = render("Card", {
    privileged: true,
    untrusted: true,
    privilegedHeader: "root",
    provenanceLabel: "external",
    children: "body",
  });
  expect(node.props).toMatchObject({ "data-privileged": true, "data-untrusted": true });
  expect(node.children.filter((n) => n.tag).map((n) => [n.tag, getText(n)])).toEqual([
    ["header", "root"],
    ["header", "external"],
    ["div", "body"],
  ]);
});

it("Dialog の開閉、Escape と背景クリック", () => {
  const onClose = vi.fn();
  const { node, setOpen, dispose } = render("Dialog", {
    open: false,
    onClose,
    ref: (el: HTMLDialogElement) =>
      Object.assign(el, {
        showModal: () => {
          el.open = true;
        },
        close: () => {
          el.open = false;
          (node.props.onClose as (e: unknown) => void)({ target: node });
        },
        getBoundingClientRect: () => ({ left: 10, right: 20, top: 10, bottom: 20 }),
      }),
  });
  setOpen(true);
  expect(node).toHaveProperty("open", true);
  const cancel = vi.fn();
  const child = { target: { type: "file" }, preventDefault: cancel };
  (node.props.onCancel as (e: unknown) => void)(child);
  expect(cancel).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  (node.props.onCancel as (e: unknown) => void)({ target: node, preventDefault: cancel });
  expect(cancel).toHaveBeenCalledOnce();
  const click = node.props["on:click"] as (e: unknown) => void;
  const down = node.props["on:pointerdown"] as (e: unknown) => void;
  const inside = { target: node, clientX: 15, clientY: 15 };
  const outside = { target: node, clientX: 0, clientY: 0 };
  down(outside);
  click(inside);
  down(inside);
  click(outside);
  down({ ...outside, target: {} });
  click(outside);
  expect(onClose).toHaveBeenCalledOnce();
  down(outside);
  click(outside);
  expect(onClose).toHaveBeenCalledTimes(2);
  setOpen(false);
  expect(node).toHaveProperty("open", false);
  setOpen(true);
  expect(node).toHaveProperty("open", true);
  onClose.mockClear();
  (node as TestNode & { close: () => void }).close();
  (node.props.onClose as (e: unknown) => void)(child);
  expect(onClose).toHaveBeenCalledOnce();
  setOpen(false);
  setOpen(true);
  expect(node).toHaveProperty("open", true);
  onClose.mockClear();
  dispose();
  expect(node).toHaveProperty("open", false);
  (node.props.onClose as (e: unknown) => void)({ target: node });
  (node.props.onCancel as (e: unknown) => void)({ target: node, preventDefault: cancel });
  down(outside);
  click(outside);
  expect(onClose).not.toHaveBeenCalled();
});

it("入力、状態、通知とログの構造", () => {
  for (const name of ["Input", "Select", "Textarea"]) {
    const { node } = render(name, { "aria-invalid": "true" });
    expect(node.tag).toBe(name.toLowerCase());
    expect(node.props["aria-invalid"]).toBe("true");
  }
  expect(render("Badge", { tone: "success" }).node.props["data-tone"]).toBe("success");
  expect(render("Notice").node.props.role).toBe("status");
  expect(render("Notice", { tone: "danger" }).node.props.role).toBe("alert");
  expect(render("Notice", { tone: "danger", role: "note" }).node.props.role).toBe("note");
  const { node } = render("CodeWell", { children: "log" });
  expect(node.tag).toBe("pre");
  expect(node.children[0]?.tag).toBe("code");
  expect(getText(node)).toBe("log");
});

it("処理中に Escape 連打で強制的に閉じても open が維持されれば再表示する", () => {
  const onClose = vi.fn();
  const { node, setOpen, dispose } = render("Dialog", {
    open: false,
    onClose,
    ref: (el: HTMLDialogElement) =>
      Object.assign(el, {
        showModal: () => {
          el.open = true;
        },
        close: () => {
          el.open = false;
        },
      }),
  });
  setOpen(true);
  const dialog = node as TestNode & { open: boolean };
  (node.props.onCancel as (e: unknown) => void)({ target: node, preventDefault: vi.fn() });
  dialog.open = false;
  (node.props.onClose as (e: unknown) => void)({ target: node });
  expect(onClose).toHaveBeenCalledTimes(2);
  expect(dialog.open).toBe(true);
  setOpen(false);
  expect(dialog.open).toBe(false);
  dispose();
});

const chrome =
  process.env.CHROME_PATH ??
  (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "/usr/bin/google-chrome");
it.skipIf(!existsSync(chrome))(
  "Select はホスト一覧の再生成後も同じ activeHostId を表示する",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "select-dom-"));
    try {
      const entry = join(dir, "hosts.tsx");
      writeFileSync(
        entry,
        `
 import {For,createSignal} from "solid-js";
 import {render} from "solid-js/web";
 import {Select} from "/src/components/ui/Field.tsx";
 const activeHostId="remote";
 const [hosts,setHosts]=createSignal([{id:"local"},{id:"remote"}]);
 render(()=><Select value={activeHostId}><For each={hosts()}>{host=><option value={host.id}>{host.id}</option>}</For></Select>,document.body);
 const el=document.querySelector("select");
 const previous=el.options[1];
 setHosts(hosts().map(host=>({...host})));
 document.body.dataset.result=[previous!==el.options[1],el.value].join("-");
 `,
      );
      await build({
        root: fileURLToPath(new URL("../", import.meta.url)),
        configFile: false,
        logLevel: "silent",
        resolve: { conditions: ["browser"] },
        plugins: [solidPlugin()],
        build: {
          outDir: dir,
          emptyOutDir: false,
          lib: { entry, formats: ["iife"], name: "hosts", fileName: () => "hosts.js" },
        },
      });
      const page = join(dir, "index.html");
      writeFileSync(page, '<body><script src="./hosts.js"></script></body>');
      const html = execFileSync(
        chrome,
        [
          "--headless",
          "--no-first-run",
          "--disable-background-networking",
          `--user-data-dir=${join(dir, "profile")}`,
          "--dump-dom",
          pathToFileURL(page).href,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 12000 },
      );
      expect(html).toContain('data-result="true-remote"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20000,
);
