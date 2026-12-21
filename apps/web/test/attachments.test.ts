import { resolve } from "node:path";
import type { AttachmentReply, AttachmentRequest } from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { createAttachments, Transfer } from "../src/components/Attachments.js";
import {
  collectNodes,
  findOne,
  getText,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

interface Harness {
  root: TestNode;
  attachments: ReturnType<typeof createAttachments>;
  setReady(value: boolean): void;
  setThread(value: string): void;
  dispose(): void;
}
let mount: (send: Transfer, legacy?: boolean) => Harness;
let batch: (fn: () => void) => void;
let locale: (language: string) => void;

beforeAll(async () => {
  const root = resolve(import.meta.dirname, "..");
  const renderer = "virtual:attachment-renderer";
  const entry = "virtual:attachment-entry";
  const source = `
    export { batch } from "solid-js";
    import { createSignal } from "solid-js";
    import { createElement, render } from "${renderer}";
    import { createAttachments } from "/src/components/Attachments.tsx";
    export { resetLocaleForTests as locale } from "/src/i18n/index.ts";
    export function mount(send, legacy) {
      const root = createElement("div");
      const [ready, setReady] = createSignal(false);
      const [thread, setThread] = createSignal("first");
      const target = () => ({ projectId: "project", threadId: thread() });
      let attachments;
      const dispose = render(() => {
        attachments = legacy
          ? createAttachments(target, () => send, ready)
          : createAttachments(target, () => send, () => true, ready);
        return [attachments.Picker(), attachments.Tray()];
      }, root);
      return { root, attachments, setReady, setThread, dispose };
    }
  `;
  const built = await build({
    root,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: [
      {
        name: "attachment-harness",
        resolveId(id) {
          if (id.endsWith(entry)) return `\0${entry}`;
          return id === renderer ? `\0${renderer}` : null;
        },
        load(id) {
          return id === `\0${entry}`
            ? source
            : id === `\0${renderer}`
              ? universalRendererSource
              : null;
        },
      },
      solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
    ],
    build: { write: false, lib: { entry, formats: ["es"], fileName: "entry" } },
  });
  const output = Array.isArray(built) ? built[0] : built;
  const chunk = output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
  if (chunk?.type !== "chunk") throw new Error("添付 UI をビルドできません");
  ({ mount, locale, batch } = await import(
    `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
  ));
});

function reply({ requestId, id, op }: AttachmentRequest): AttachmentReply {
  return {
    t: "attachment.result",
    requestId,
    ...(op === "finish"
      ? {
          item: {
            id,
            name: "photo.png",
            byteLength: 1,
            mimeType: "image/png",
            kind: "image",
            sha256: "0".repeat(64),
          },
        }
      : {}),
  };
}
function finishGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const photo = new File(["a"], "photo.png", { type: "image/png" });
let ui: Harness;
function setup(legacy = false) {
  const send = vi.fn<Transfer>(async (request) => reply(request));
  ui = mount(send, legacy);
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const select = (...files: File[]) => {
    const input = findOne(ui.root, (n) => n.tag === "input");
    (input.props.onChange as (e: unknown) => void)({ currentTarget: { files } });
  };
  const images = () => collectNodes(ui.root, (n) => n.tag === "img");
  const roles = (role: string) => collectNodes(ui.root, (n) => n.props.role === role).map(getText);
  const ops = () => send.mock.calls.map(([r]) => r.op);
  return { send, select, images, roles, ops, revoke, ...ui };
}
afterEach(() => {
  ui?.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  locale("en-US");
});

it("サンドボックスが無効なら画像の URL とサムネイルを作らない", () => {
  vi.stubGlobal("window", { anyprojectsDesktop: { rendererSandboxed: false } });
  const create = vi.spyOn(URL, "createObjectURL");
  const { select, images } = setup();
  select(photo);
  expect(images()).toHaveLength(0);
  expect(create).not.toHaveBeenCalled();
});
it("ピッカー復帰時に画像を保持し、再同期後もサムネイルを維持して転送する", async () => {
  const { select, images, roles, attachments, ops, setReady, send } = setup();
  select(new File(["a"], "photo.PNG"));
  const preview = images()[0];
  expect(preview?.props.src).toMatch(/^blob:/);
  expect(roles("status")).toEqual(["Waiting for sync…"]);
  locale("ja-JP");
  expect(roles("status")).toEqual(["同期完了を待機中…"]);
  expect(attachments.busy()).toBe(true);
  expect(attachments.items()).toEqual([]);
  expect(ops()).toEqual([]);
  setReady(true);
  expect(roles("status")).toEqual(["転送中…"]);
  await vi.waitFor(() => expect(attachments.busy()).toBe(false));
  expect(ops()).toEqual(["begin", "chunk", "finish"]);
  expect(attachments.items()).toMatchObject([
    { id: send.mock.calls[2]?.[0].id, name: "photo.png" },
  ]);
  expect(roles("status")).toEqual([]);
  expect(images()[0]).toBe(preview);
});

it("先行する finish の応答を待ち、転送中に追加した画像も順に処理する", async () => {
  const { send, select, ops, setReady, attachments } = setup();
  const gate = finishGate();
  send.mockImplementation(async (request) => {
    if (request.op === "finish") await gate.promise;
    return reply(request);
  });
  select(photo, photo);
  setReady(true);
  await vi.waitFor(() => expect(ops()).toContain("finish"));
  select(photo);
  expect(ops()).toEqual(["begin", "chunk", "finish"]);
  gate.resolve();
  await vi.waitFor(() => expect(attachments.items()).toHaveLength(3));
  expect(ops()).toEqual(Array(3).fill(["begin", "chunk", "finish"]).flat());
});

it("チャンク中断後はエラーを出さず、新しい ID で再開する", async () => {
  const { send, select, roles, ops, setReady, attachments, images } = setup();
  send
    .mockImplementationOnce(async (request) => reply(request))
    .mockImplementationOnce(async () => {
      setReady(false);
      throw new Error("offline");
    });
  setReady(true);
  select(photo);
  await vi.waitFor(() => expect(roles("status")).toEqual(["Waiting for sync…"]));
  expect(roles("alert")).toEqual([]);
  expect(images()).toHaveLength(1);
  expect(attachments.busy()).toBe(true);
  setReady(true);
  await vi.waitFor(() => expect(attachments.items()).toHaveLength(1));
  expect(ops()).toEqual(["begin", "chunk", "begin", "chunk", "finish"]);
  expect(send.mock.calls[0]?.[0].id).not.toBe(send.mock.calls[2]?.[0].id);
});

it("同期済みの拒否は一度で終了し、URL を解放してエラーを表示する", async () => {
  const { send, select, images, roles, revoke, setReady, attachments } = setup();
  send.mockRejectedValue(new Error("denied"));
  select(photo);
  const url = images()[0]?.props.src;
  setReady(true);
  await vi.waitFor(() => expect(roles("alert")).toEqual(["Failed to transfer photo.png. denied"]));
  expect(send).toHaveBeenCalledTimes(1);
  expect(revoke).toHaveBeenCalledWith(url);
  expect(images()).toHaveLength(0);
  expect(attachments.busy()).toBe(false);
});

it("個別削除・スレッド変更・破棄時に URL を解放し旧スレッドの完了を無視する", async () => {
  const { send, select, images, revoke, setThread, setReady, attachments, ops } = setup();
  const gate = finishGate();
  send.mockImplementation(async (request) => {
    if (request.op === "finish") await gate.promise;
    return reply(request);
  });
  select(photo, photo);
  const urls = images().map((n) => n.props.src);
  const remove = findOne(ui.root, (n) => n.props["aria-label"] === "Remove photo.png");
  (remove.props.onClick as () => void)();
  expect(revoke).toHaveBeenCalledWith(urls[0]);
  setReady(true);
  await vi.waitFor(() => expect(ops()).toContain("finish"));
  setThread("second");
  expect(revoke).toHaveBeenCalledWith(urls[1]);
  expect(images()).toHaveLength(0);
  select(photo);
  gate.resolve();
  await vi.waitFor(() => expect(attachments.busy()).toBe(false));
  expect(send.mock.calls[3]?.[0].threadId).toBe("second");
  expect(attachments.items().map((i) => i.id)).toEqual([send.mock.calls[3]?.[0].id]);
  const url = images()[0]?.props.src;
  ui.dispose();
  expect(revoke).toHaveBeenCalledWith(url);
  expect(revoke).toHaveBeenCalledTimes(3);
});

it("第4引数を省略すると enabled が選択と転送の両方を制御する", async () => {
  const { select, setReady, attachments, images, ops } = setup(true);
  select(photo);
  expect(images()).toHaveLength(0);
  setReady(true);
  select(photo);
  await vi.waitFor(() => expect(attachments.items()).toHaveLength(1));
  expect(ops()).toEqual(["begin", "chunk", "finish"]);
});

it("同期完了とスレッド切替が同時でも待機中の画像を別スレッドへ送らない", () => {
  const { select, setReady, setThread, images, revoke, send } = setup();
  select(photo, photo);
  batch(() => {
    setReady(true);
    setThread("second");
  });
  expect(send).not.toHaveBeenCalled();
  expect(images()).toHaveLength(0);
  expect(revoke).toHaveBeenCalledTimes(2);
});

it("同期前でも MIME が空の画像に画像上限を適用し、SVG はプレビューしない", () => {
  const { select, images, roles, send, attachments } = setup();
  const large = new File([], "large.JPG");
  Object.defineProperty(large, "size", { value: 15 * 1024 * 1024 + 1 });
  select(large);
  expect(roles("alert")[0]).toContain("15 MB");
  expect(attachments.busy()).toBe(false);
  select(new File(["a"], "unsafe.SVG", { type: "image/png" }));
  expect(attachments.busy()).toBe(true);
  expect(images()).toHaveLength(0);
  expect(send).not.toHaveBeenCalled();
});
