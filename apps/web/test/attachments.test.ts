import { resolve } from "node:path";
import type { AttachmentReply, AttachmentRequest, PromptAttachment } from "@anyprojects/contracts";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type {
  AttachmentHttpTransport,
  createAttachments,
  Transfer,
} from "../src/components/Attachments.js";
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
interface SentHarness {
  root: TestNode;
  dispose(): void;
}
let mount: (send: Transfer, legacy?: boolean, http?: AttachmentHttpTransport) => Harness;
let mountSent: (
  item: PromptAttachment,
  send: Transfer,
  http?: AttachmentHttpTransport,
) => SentHarness;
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
    import { AttachmentHttpContext, createAttachments, SentAttachment } from "/src/components/Attachments.tsx";
    export { resetLocaleForTests as locale } from "/src/i18n/index.ts";
    export function mount(send, legacy, http) {
      const root = createElement("div");
      const [ready, setReady] = createSignal(false);
      const [thread, setThread] = createSignal("first");
      const target = () => ({ projectId: "project", threadId: thread() });
      let attachments;
      const dispose = render(() => {
        const content = () => {
          attachments = legacy
            ? createAttachments(target, () => send, ready)
            : createAttachments(target, () => send, () => true, ready);
          return [attachments.Picker(), attachments.Tray()];
        };
        if (http) {
          return AttachmentHttpContext.Provider({ value: http, get children() { return content(); } });
        }
        return content();
      }, root);
      return { root, attachments, setReady, setThread, dispose };
    }
    export function mountSent(item, send, http) {
      const root = createElement("div");
      const target = { projectId: "project", threadId: "first" };
      const dispose = render(() => {
        const content = () => SentAttachment({ item, target, transfer: send });
        if (http) {
          return AttachmentHttpContext.Provider({ value: http, get children() { return content(); } });
        }
        return content();
      }, root);
      return { root, dispose };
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
  ({ mount, mountSent, locale, batch } = await import(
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
function setup(legacy = false, http?: AttachmentHttpTransport) {
  const send = vi.fn<Transfer>(async (request) => reply(request));
  ui = mount(send, legacy, http);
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
  expect(attachments.hasEntries()).toBe(true);
  expect(attachments.items()).toEqual([]);
  expect(ops()).toEqual([]);
  setReady(true);
  expect(roles("status")).toEqual(["転送中…"]);
  await vi.waitFor(() => expect(attachments.busy()).toBe(false));
  expect(attachments.hasEntries()).toBe(true);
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
  expect(attachments.hasEntries()).toBe(false);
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

it("direct_http モードでは HTTP POST で添付をアップロードし WS チャンクを使わない", async () => {
  const uploadedItem: PromptAttachment = {
    id: "http-att-1",
    name: "photo.png",
    byteLength: 1,
    mimeType: "image/png",
    kind: "image",
    sha256: "b".repeat(64),
  };
  const fetchMock = vi.fn<typeof fetch>(
    async () =>
      new Response(JSON.stringify(uploadedItem), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
  );
  const markUnavailable = vi.fn();
  const { select, setReady, attachments, send } = setup(false, {
    getConfig: () => ({
      endpointUrl: "http://127.0.0.1:43120/api/attachments",
      headers: { "x-anyprojects-local-token": "apl_test_token" },
    }),
    markUnavailable,
    fetch: fetchMock,
  });

  setReady(true);
  select(photo);
  await vi.waitFor(() => expect(attachments.items()).toHaveLength(1));

  expect(send).not.toHaveBeenCalled();
  expect(markUnavailable).not.toHaveBeenCalled();
  expect(attachments.items()).toEqual([uploadedItem]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [calledUrl, init] = fetchMock.mock.calls[0] ?? [];
  const parsed = new URL(String(calledUrl));
  expect(parsed.origin + parsed.pathname).toBe("http://127.0.0.1:43120/api/attachments");
  expect(parsed.searchParams.get("projectId")).toBe("project");
  expect(parsed.searchParams.get("threadId")).toBe("first");
  expect(parsed.searchParams.get("filename")).toBe("photo.png");
  expect(parsed.searchParams.get("mimeType")).toBe("image/png");
  expect(init?.method).toBe("POST");
  expect(init?.headers).toMatchObject({
    "x-anyprojects-local-token": "apl_test_token",
    "content-type": "image/png",
  });
  expect(init?.body).toBe(photo);
});

it("HTTP アップロードが CORS/401 で失敗したら WS 転送へフォールバックしエンドポイントを無効化する", async () => {
  const fetchMock = vi.fn<typeof fetch>(async () => {
    throw new TypeError("Failed to fetch");
  });
  const markUnavailable = vi.fn();
  const { select, setReady, attachments, ops } = setup(false, {
    getConfig: () => ({
      endpointUrl: "http://127.0.0.1:43120/api/attachments",
      headers: { "x-anyprojects-local-token": "apl_test_token" },
    }),
    markUnavailable,
    fetch: fetchMock,
  });

  setReady(true);
  select(photo);
  await vi.waitFor(() => expect(attachments.items()).toHaveLength(1));

  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(ops()).toEqual(["begin", "chunk", "finish"]);
  expect(markUnavailable).toHaveBeenCalledWith("http://127.0.0.1:43120/api/attachments");
});

it("HTTP アップロードの 400/413 拒否は WS へフォールバックせずエラー表示する", async () => {
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response("Invalid attachment", { status: 400 }),
  );
  const markUnavailable = vi.fn();
  const { select, setReady, roles, send } = setup(false, {
    getConfig: () => ({
      endpointUrl: "http://127.0.0.1:43120/api/attachments",
      headers: { "x-anyprojects-local-token": "apl_test_token" },
    }),
    markUnavailable,
    fetch: fetchMock,
  });

  setReady(true);
  select(photo);
  await vi.waitFor(() =>
    expect(roles("alert")).toEqual(["Failed to transfer photo.png. Invalid attachment"]),
  );
  expect(send).not.toHaveBeenCalled();
  expect(markUnavailable).not.toHaveBeenCalled();
});

it("SentAttachment は direct_http モードで HTTP GET ダウンロードし、CORS 失敗時は WS へフォールバックする", async () => {
  const clicked: Array<{ href: string; download: string }> = [];
  vi.stubGlobal("document", {
    createElement: () => ({
      href: "",
      download: "",
      click(this: { href: string; download: string }) {
        clicked.push({ href: this.href, download: this.download });
      },
    }),
  });
  const createdBlobs: Blob[] = [];
  const createUrl = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    createdBlobs.push(blob as Blob);
    return `blob:mock-${createdBlobs.length}`;
  });
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

  const svgItem: PromptAttachment = {
    id: "att-svg",
    name: "diagram.svg",
    byteLength: 6,
    mimeType: "image/svg+xml",
    kind: "file",
    sha256: "c".repeat(64),
  };
  const send = vi.fn<Transfer>(async (req) => ({
    t: "attachment.result",
    requestId: req.requestId,
    data: btoa("<svg/>"),
  }));
  const fetchMock = vi.fn<typeof fetch>(
    async () =>
      new Response("<svg/>", {
        status: 200,
        headers: {
          "content-type": "image/svg+xml",
          etag: `"${svgItem.sha256}"`,
          "cache-control": "private, max-age=31536000, immutable",
        },
      }),
  );
  const markUnavailable = vi.fn();

  const sentHttp = mountSent(svgItem, send, {
    getConfig: () => ({
      endpointUrl: "https://host.tail.ts.net/api/attachments",
      headers: { Authorization: "Bearer apd_token" },
    }),
    markUnavailable,
    fetch: fetchMock,
  });
  try {
    const button = findOne(sentHttp.root, (n) => n.tag === "button");
    (button.props.onClick as () => void)();
    await vi.waitFor(() => expect(clicked).toHaveLength(1));

    expect(send).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0] ?? [];
    const parsed = new URL(String(calledUrl));
    expect(parsed.origin + parsed.pathname).toBe("https://host.tail.ts.net/api/attachments");
    expect(parsed.searchParams.get("id")).toBe("att-svg");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer apd_token" });
    // Non-image files (including SVG) are forced to application/octet-stream
    expect(createdBlobs[0]?.type).toBe("application/octet-stream");
    expect(clicked[0]).toEqual({ href: "blob:mock-1", download: "diagram.svg" });
  } finally {
    sentHttp.dispose();
  }
  expect(revokeUrl).toHaveBeenCalledWith("blob:mock-1");

  // Fallback to WS when HTTP fetch fails with CORS/network TypeError
  fetchMock.mockRejectedValueOnce(new TypeError("CORS blocked"));
  const sentFallback = mountSent(svgItem, send, {
    getConfig: () => ({
      endpointUrl: "http://127.0.0.1:43120/api/attachments",
      headers: { "x-anyprojects-local-token": "apl_local" },
    }),
    markUnavailable,
    fetch: fetchMock,
  });
  try {
    const button = findOne(sentFallback.root, (n) => n.tag === "button");
    (button.props.onClick as () => void)();
    await vi.waitFor(() => expect(clicked).toHaveLength(2));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ op: "read", id: "att-svg", offset: 0 });
    expect(markUnavailable).toHaveBeenCalledWith("http://127.0.0.1:43120/api/attachments");
  } finally {
    sentFallback.dispose();
  }
  expect(createUrl).toHaveBeenCalledTimes(2);
});

it("SentAttachment は音声添付で自動ダウンロードせずにインライン audio プレイヤーを展開し、破棄時に Blob URL を解放する", async () => {
  const clicked: Array<{ href: string; download: string }> = [];
  vi.stubGlobal("document", {
    createElement: () => ({
      href: "",
      download: "",
      click(this: { href: string; download: string }) {
        clicked.push({ href: this.href, download: this.download });
      },
    }),
  });
  const createdBlobs: Blob[] = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    createdBlobs.push(blob as Blob);
    return `blob:audio-${createdBlobs.length}`;
  });
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

  const audioItem: PromptAttachment = {
    id: "att-flac",
    name: "vocal-stem.flac",
    byteLength: 8,
    mimeType: "audio/flac",
    kind: "file",
    verifiedMediaKind: "audio",
    sha256: "d".repeat(64),
  };
  const send = vi.fn<Transfer>(async (req) => ({
    t: "attachment.result",
    requestId: req.requestId,
    data: btoa("fLaC0000"),
  }));

  const mounted = mountSent(audioItem, send);
  try {
    const playBtn = findOne(mounted.root, (n) => n.props["data-attachment-play"] === "true");
    const downloadBtn = findOne(
      mounted.root,
      (n) => n.props["data-attachment-download"] === "true",
    );
    expect(collectNodes(mounted.root, (n) => n.tag === "audio")).toHaveLength(0);

    (playBtn.props.onClick as () => void)();
    await vi.waitFor(() =>
      expect(collectNodes(mounted.root, (n) => n.tag === "audio")).toHaveLength(1),
    );
    expect(clicked).toHaveLength(0);
    expect(createdBlobs[0]?.type).toBe("audio/flac");
    expect(collectNodes(mounted.root, (n) => n.tag === "audio")[0]?.props.src).toBe("blob:audio-1");
    expect(collectNodes(mounted.root, (n) => n.tag === "track")).toHaveLength(1);

    (downloadBtn.props.onClick as () => void)();
    expect(clicked).toEqual([{ href: "blob:audio-1", download: "vocal-stem.flac" }]);
  } finally {
    mounted.dispose();
  }
  expect(revokeUrl).toHaveBeenCalledWith("blob:audio-1");

  // Unverified/legacy record with self-declared audio MIME (no verifiedMediaKind) must stay download-only
  const legacyAudioItem: PromptAttachment = {
    id: "att-legacy",
    name: "legacy.flac",
    byteLength: 8,
    mimeType: "audio/flac",
    kind: "file",
    sha256: "e".repeat(64),
  };
  const mountedLegacy = mountSent(legacyAudioItem, send);
  try {
    expect(
      collectNodes(mountedLegacy.root, (n) => n.props["data-attachment-play"] === "true"),
    ).toHaveLength(0);
    expect(collectNodes(mountedLegacy.root, (n) => n.tag === "audio")).toHaveLength(0);
    const btn = findOne(mountedLegacy.root, (n) => n.tag === "button");
    (btn.props.onClick as () => void)();
    await vi.waitFor(() => expect(clicked).toHaveLength(2));
    expect(createdBlobs[1]?.type).toBe("application/octet-stream");
    expect(clicked[1]).toEqual({ href: "blob:audio-2", download: "legacy.flac" });
  } finally {
    mountedLegacy.dispose();
  }
  expect(revokeUrl).toHaveBeenCalledWith("blob:audio-2");
});
