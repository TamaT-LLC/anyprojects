import { resolve } from "node:path";
import type {
  ArenaPreviewResult,
  HtmlArtifactSummary,
  MediaArtifact,
  ToolCallItem,
} from "@anyprojects/contracts";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it, vi } from "vitest";
import {
  isLocalPreviewConnection,
  isPreviewResult,
  localAppUrl,
  previewGeometry,
  previewUnavailableMessage,
  recordedChecks,
  resolveSafeModel3DResourceUrl,
  scrollRatio,
} from "../src/arena-preview.js";
import {
  formatDataPreview,
  formatJsonLossless,
  parseDelimitedTable,
} from "../src/components/ArenaPreviewRenderers.js";
import { createPreviewBridge } from "../src/components/isolated-html.js";
import { createModel3DLoadingManager } from "../src/components/PreviewModel3D.js";
import {
  collectNodes,
  getText,
  type TestNode,
  universalRendererSource,
} from "./universal-renderer.js";

describe("Arena preview boundaries", () => {
  it("requires the page and WebSocket to be local", () => {
    const local = { hostname: "127.0.0.1", protocol: "http:" };
    expect(isLocalPreviewConnection("ws://localhost:4100/ws", local)).toBe(true);
    expect(
      isLocalPreviewConnection("ws://[::1]:4100/ws", { hostname: "", protocol: "file:" }),
    ).toBe(true);
    expect(
      isLocalPreviewConnection("ws://127.0.0.1/ws", {
        hostname: "example.org",
        protocol: "https:",
      }),
    ).toBe(false);
    for (const url of [
      "ws://localhost.evil.test",
      "wss://100.64.0.1/ws",
      "file://localhost",
      "://",
    ]) {
      expect(isLocalPreviewConnection(url, local)).toBe(false);
    }
  });

  it("only accepts the exact server origin and entry shape for automatic previews", () => {
    const host = "a".repeat(32);
    const sample = {
      threadId: "one",
      kind: "site",
      entry: "preview.html",
      modifiedAt: 23,
      url: `http://${host}.localhost:43225/`,
    };
    const inline = { ...sample, url: undefined, srcdoc: "<p>ok</p>" };
    expect(isPreviewResult(inline)).toBe(true);
    for (const srcdoc of ["", undefined, "あ".repeat(1500000)])
      expect(isPreviewResult({ ...inline, srcdoc })).toBe(false);
    expect(isPreviewResult({ ...sample, srcdoc: "bad" })).toBe(false);
    const image = {
      ...sample,
      url: undefined,
      kind: "image",
      dataUrl: "data:image/png;base64,YQ==",
    };
    expect(isPreviewResult(image)).toBe(true);
    expect(isPreviewResult({ ...image, dataUrl: "data:text/html;base64,YQ==" })).toBe(false);
    const large = { threadId: "a", kind: "unavailable", reason: "too-large" } as const;
    expect(isPreviewResult(large)).toBe(true);
    expect(previewUnavailableMessage(large)).toContain("too large");
    expect(isPreviewResult(sample)).toBe(true);
    expect(isPreviewResult({ ...sample, kind: "image" })).toBe(true);
    expect(isPreviewResult({ threadId: "one", kind: "unavailable", reason: "build" })).toBe(true);
    expect(isPreviewResult({ ...sample, modifiedAt: Infinity })).toBe(false);
    expect(isPreviewResult({ ...sample, entry: "a".repeat(121) })).toBe(false);
    expect(isPreviewResult({ ...sample, kind: "unknown" })).toBe(false);
    // Extended preview kinds (video, audio, model3d, markdown, diagram, table, data)
    expect(
      isPreviewResult({
        ...sample,
        kind: "video",
        entry: "preview.mp4",
        url: undefined,
        dataUrl: "data:video/mp4;base64,YQ==",
      }),
    ).toBe(true);
    expect(
      isPreviewResult({
        ...sample,
        kind: "video",
        entry: "preview.mp4",
        url: undefined,
        dataUrl: "data:text/html;base64,YQ==",
      }),
    ).toBe(false);
    expect(
      isPreviewResult({
        ...sample,
        kind: "audio",
        entry: "preview.mp3",
        url: undefined,
        dataUrl: "data:audio/mpeg;base64,YQ==",
      }),
    ).toBe(true);
    for (const [entry, mime] of [
      ["preview.flac", "audio/flac"],
      ["preview.opus", "audio/ogg"],
      ["preview.aac", "audio/aac"],
      ["preview.aiff", "audio/aiff"],
      ["preview.weba", "audio/webm"],
    ] as const) {
      expect(
        isPreviewResult({
          ...sample,
          kind: "audio",
          entry,
          url: undefined,
          dataUrl: `data:${mime};base64,YQ==`,
        }),
      ).toBe(true);
    }
    expect(
      isPreviewResult({
        ...sample,
        kind: "model3d",
        format: "glb",
        entry: "preview.glb",
        url: undefined,
        dataUrl: "data:model/gltf-binary;base64,Z2xURg==",
      }),
    ).toBe(true);
    expect(
      isPreviewResult({
        ...sample,
        kind: "model3d",
        format: "glb",
        entry: "preview.glb",
        url: undefined,
        dataUrl: "data:model/gltf+json;base64,e30=",
      }),
    ).toBe(false);
    expect(
      isPreviewResult({
        ...sample,
        kind: "model3d",
        format: "gltf",
        entry: "preview.gltf",
        url: undefined,
        dataUrl: "data:model/gltf+json;base64,e30=",
      }),
    ).toBe(true);
    expect(
      isPreviewResult({
        ...sample,
        kind: "markdown",
        entry: "preview.md",
        url: undefined,
        text: "# Hello",
      }),
    ).toBe(true);
    expect(
      isPreviewResult({
        ...sample,
        kind: "markdown",
        entry: "preview.md",
        url: undefined,
        text: "bad\0nul",
      }),
    ).toBe(false);
    expect(
      isPreviewResult({
        ...sample,
        kind: "diagram",
        entry: "preview.mmd",
        url: undefined,
        text: "flowchart TD\nA-->B",
      }),
    ).toBe(true);
    expect(
      isPreviewResult({
        ...sample,
        kind: "diagram",
        entry: "preview.mmd",
        url: undefined,
        text: "x".repeat(256 * 1024 + 1),
      }),
    ).toBe(false);
    expect(
      isPreviewResult({
        ...sample,
        kind: "table",
        format: "csv",
        entry: "preview.csv",
        url: undefined,
        text: "a,b\n1,2",
      }),
    ).toBe(true);
    expect(
      isPreviewResult({
        ...sample,
        kind: "table",
        format: "xlsx",
        entry: "preview.csv",
        url: undefined,
        text: "a,b\n1,2",
      }),
    ).toBe(false);
    expect(
      isPreviewResult({
        ...sample,
        kind: "data",
        language: "json",
        entry: "preview.json",
        url: undefined,
        text: '{"ok":true}',
      }),
    ).toBe(true);
    expect(
      isPreviewResult({
        ...sample,
        kind: "data",
        language: "python",
        entry: "preview.py",
        url: undefined,
        text: "print(1)",
      }),
    ).toBe(false);
    for (const url of [
      "javascript:alert(0)",
      "file:///x",
      "http://localhost:43120/",
      "http://127.0.0.1:1234/",
      `http://${host}.localhost:99999/`,
      `http://${host}.localhost:0/`,
      `http://${host}.localhost.evil.test:45/`,
      `http://${host}.localhost:80/?token=123`,
      `http://${host}.localhost:44/script`,
    ])
      expect(isPreviewResult({ ...sample, url })).toBe(false);
  });

  it("limits explicitly attached apps to distinct, non-reserved loopback ports", () => {
    const reserved = ["ws://localhost:43120/ws", "http://127.0.0.1:5188/"];
    expect(localAppUrl(" http://localhost:3000 ", reserved)).toBe("http://localhost:3000/");
    expect(localAppUrl("http://127.0.0.1:3000/home", reserved)).toBe("http://127.0.0.1:3000/home");
    expect(localAppUrl("https://localhost:8080/", reserved)).toBe("https://localhost:8080/");
    const candidate = "http://candidate.localhost:3000/";
    expect(localAppUrl(candidate, reserved)).toBe(candidate);
    for (const url of [
      "http://[::1]:3000/",
      "https://[::1]:8080/",
      "http://[0:0:0:0:0:0:0:1]:3000/",
      "http://candidate.localhost:43120/",
      "http://candidate.localhost.example.org:3000/",
      "http://127.0.0.1:43120/",
      "http://localhost:5188/",
      "http://localhost",
      "http://user:password@localhost:3000",
      "http://localhost:3000/#foo",
      "http://localhost:3000/?q=x",
      "file:///tmp/page",
      "http://127.1:3000/",
      "http://localhost.test:3000/",
      "https://example.com:4444",
      "http://localhost:3000@remote.test",
      "http://[::1]:65536/",
    ])
      expect(localAppUrl(url, reserved)).toBe(null);
  });

  it("keeps the requested CSS viewport and scales the full available height", () => {
    expect(previewGeometry("fit", 560, 710)).toEqual({ width: 560, height: 710, scale: 1 });
    expect(previewGeometry("desktop", 640, 560)).toEqual({ width: 1280, height: 1120, scale: 0.5 });
    expect(previewGeometry("mobile", 720, 560)).toEqual({ width: 390, height: 560, scale: 1 });
    expect(previewGeometry("mobile", 195, 560)).toEqual({ width: 390, height: 1120, scale: 0.5 });
  });

  it("only forwards finite scroll fractions", () => {
    const type = "anyprojects.preview.scroll";
    for (const ratio of [0, 0.15, 1]) expect(scrollRatio({ type, ratio })).toBe(ratio);
    for (const ratio of [-1, 2, null, NaN, Infinity, "0.5"])
      expect(scrollRatio({ type, ratio })).toBe(null);
    expect(scrollRatio({ type: "anyprojects.preview.ready", ratio: 1 })).toBe(null);
    expect(scrollRatio(null)).toBe(null);
  });
});

describe("Arena check evidence", () => {
  const item: ToolCallItem = {
    id: "c",
    kind: "toolCall",
    threadId: "A",
    turnId: "2",
    toolKind: "exec",
    toolName: "Bash",
    acpToolCallId: "tool",
    status: "completed",
    inputSummary: "pnpm test",
    outputBlobSha256: null,
  };
  it("keeps command outcomes and only the candidate’s current turn", () => {
    const failed = {
      ...item,
      inputSummary: "pnpm --filter @anyprojects/web typecheck",
      status: "failed" as const,
    };
    const checks = recordedChecks(
      [
        { ...item, threadId: "B" },
        { ...item, turnId: "1" },
        { ...item, toolKind: "read" },
        item,
        failed,
        {
          ...item,
          toolKind: "execute",
          inputSummary: 'Run: {"command":"cd web && pnpm exec vitest run","cwd":"web"}',
        },
        {
          ...item,
          toolKind: "shell",
          inputSummary: '{"cmd":["/bin/zsh","-lc","CI=true npm run test:unit"]}',
        },
      ],
      "A",
      "2",
    );
    expect(checks.map((check) => check.inputSummary)).toEqual([
      "pnpm test",
      failed.inputSummary,
      "cd web && pnpm exec vitest run",
      "/bin/zsh -lc CI=true npm run test:unit",
    ]);
    expect(checks[1]?.status).toBe("failed");
    expect(recordedChecks([item], "A", undefined)).toEqual([]);
  });
  it("does not mistake descriptions, arguments and partial records for runs", () => {
    const data = [
      "echo 'pnpm test'",
      "rg vitest",
      "git commit -m 'go test'",
      "pnpm testing",
      'pnpm test: {"command":"pwd"}',
      'shell: {"command":"pnpm test…',
      '{"description":"pnpm test"}',
    ];
    expect(
      recordedChecks(
        data.map((inputSummary) => ({ ...item, inputSummary })),
        "A",
        "2",
      ),
    ).toEqual([]);
  });
});

describe("Arena preview parsers and renderers", () => {
  it("parses RFC 4180 CSV and TSV with quotes, CRLF, embedded newlines and bounds", () => {
    const csv = 'name,note,score\r\n"Alice, A.","Line 1\n""quoted""",10\r\nBob,Simple\r\n';
    expect(parseDelimitedTable(csv, ",")).toEqual({
      headers: ["name", "note", "score"],
      rows: [
        ["Alice, A.", 'Line 1\n"quoted"', "10"],
        ["Bob", "Simple", ""],
      ],
      totalRows: 2,
      totalCols: 3,
      truncatedRows: false,
      truncatedCols: false,
    });
    expect(parseDelimitedTable("k\tv\n1\t2", "\t")).toMatchObject({
      headers: ["k", "v"],
      rows: [["1", "2"]],
    });
    const big = `a,b,c\n${Array.from({ length: 5 }, (_, i) => `${i},x,y`).join("\n")}`;
    expect(parseDelimitedTable(big, ",", 2, 2)).toEqual({
      headers: ["a", "b"],
      rows: [
        ["0", "x"],
        ["1", "x"],
      ],
      totalRows: 5,
      totalCols: 3,
      truncatedRows: true,
      truncatedCols: true,
    });
    // Single-column quoted empty-string record (with and without trailing newline) must be preserved
    expect(parseDelimitedTable('name\r\n""', ",")).toEqual({
      headers: ["name"],
      rows: [[""]],
      totalRows: 1,
      totalCols: 1,
      truncatedRows: false,
      truncatedCols: false,
    });
    expect(parseDelimitedTable('name\r\n""\r\n', ",")).toEqual({
      headers: ["name"],
      rows: [[""]],
      totalRows: 1,
      totalCols: 1,
      truncatedRows: false,
      truncatedCols: false,
    });
    expect(parseDelimitedTable('name\n""', "\t")).toEqual({
      headers: ["name"],
      rows: [[""]],
      totalRows: 1,
      totalCols: 1,
      truncatedRows: false,
      truncatedCols: false,
    });
    expect(parseDelimitedTable('name\n""\n', "\t")).toEqual({
      headers: ["name"],
      rows: [[""]],
      totalRows: 1,
      totalCols: 1,
      truncatedRows: false,
      truncatedCols: false,
    });
  });

  it("syncs scroll position onto a hidden DOM preview pane once it becomes visible and disconnects observer on dispose", () => {
    const callbacks = new Map<object, () => void>();
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private target: object | undefined;
        constructor(private readonly cb: () => void) {}
        observe(el: object) {
          this.target = el;
          callbacks.set(el, this.cb);
        }
        disconnect() {
          disconnect();
          if (this.target) callbacks.delete(this.target);
        }
      },
    );
    const makeScrollEl = (visible: boolean) => {
      const listeners = new Map<string, () => void>();
      return {
        clientWidth: visible ? 400 : 0,
        clientHeight: visible ? 200 : 0,
        scrollHeight: visible ? 1000 : 0,
        scrollTop: 0,
        addEventListener(type: string, fn: () => void) {
          listeners.set(type, fn);
        },
        removeEventListener(type: string) {
          listeners.delete(type);
        },
        triggerScroll() {
          listeners.get("scroll")?.();
        },
      };
    };
    try {
      const bridge = createPreviewBridge(() => true);
      const elA = makeScrollEl(true);
      const elB = makeScrollEl(false);
      const handleA = bridge.bindScrollable(elA as unknown as HTMLElement);
      const handleB = bridge.bindScrollable(elB as unknown as HTMLElement);

      elA.scrollTop = 400; // 400 / (1000 - 200) = 0.5
      elA.triggerScroll();
      expect(elB.scrollTop).toBe(0);

      // Candidate B becomes visible on narrow viewport switch
      elB.clientWidth = 400;
      elB.clientHeight = 200;
      elB.scrollHeight = 1000;
      callbacks.get(elB)?.();
      expect(elB.scrollTop).toBe(400);

      handleA.dispose();
      handleB.dispose();
      expect(disconnect).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restricts 3D model resource URLs to same-origin preview assets, blob:, and safe data: URIs", () => {
    const entryLocal = `http://${"a".repeat(32)}.localhost:43123/`;
    const otherLocal = `http://${"b".repeat(32)}.localhost:43123/mesh.bin`;
    const entryData = "data:model/gltf-binary;base64,Z2xURg==";

    expect(resolveSafeModel3DResourceUrl("blob:http://127.0.0.1:5173/abc-123", entryLocal)).toBe(
      "blob:http://127.0.0.1:5173/abc-123",
    );
    expect(resolveSafeModel3DResourceUrl("data:image/png;base64,YQ==", entryLocal)).toBe(
      "data:image/png;base64,YQ==",
    );
    expect(
      resolveSafeModel3DResourceUrl("data:application/octet-stream;base64,YQ==", entryData),
    ).toBe("data:application/octet-stream;base64,YQ==");
    expect(
      resolveSafeModel3DResourceUrl("data:application/gltf-buffer;base64,YQ==", entryData),
    ).toBe("data:application/gltf-buffer;base64,YQ==");
    expect(resolveSafeModel3DResourceUrl(entryData, entryData)).toBe(entryData);
    expect(resolveSafeModel3DResourceUrl(`${entryLocal}mesh.bin`, entryLocal)).toBe(
      `${entryLocal}mesh.bin`,
    );
    expect(resolveSafeModel3DResourceUrl("mesh.bin", entryLocal)).toBe(`${entryLocal}mesh.bin`);

    for (const blocked of [
      "https://evil.test/model.bin",
      "//evil.test/model.bin",
      "http://127.0.0.1:43120/ws",
      "http://localhost:43120/secret",
      otherLocal,
      "file:///etc/passwd",
      "data:image/svg+xml;base64,PHN2Zy8+",
      "data:text/html;base64,PHNjcmlwdD4=",
    ]) {
      expect(resolveSafeModel3DResourceUrl(blocked, entryLocal), blocked).toBe(null);
      expect(resolveSafeModel3DResourceUrl(blocked, entryData), blocked).toBe(null);
    }
    expect(resolveSafeModel3DResourceUrl("mesh.bin", entryData)).toBe(null);

    const { manager, hasBlockedResource } = createModel3DLoadingManager(entryLocal);
    expect(hasBlockedResource()).toBe(false);
    expect(manager.resolveURL(`${entryLocal}mesh.bin`)).toBe(`${entryLocal}mesh.bin`);
    expect(hasBlockedResource()).toBe(false);
    expect(() => manager.resolveURL("https://evil.test/exfil.png")).toThrow(
      "External 3D model resource blocked",
    );
    expect(hasBlockedResource()).toBe(true);
  });

  it("blocks external buffer and texture fetches inside real GLTFLoader.parse for both .gltf and .glb", async () => {
    const entryLocal = `http://${"a".repeat(32)}.localhost:43123/`;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      throw new Error(`Unexpected fetch: ${String(input)}`);
    });
    const imgSrcSetter = vi.fn();
    vi.stubGlobal("self", globalThis);
    vi.stubGlobal("createImageBitmap", vi.fn());
    vi.stubGlobal("document", {
      createElementNS: () => ({
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        set src(value: string) {
          imgSrcSetter(value);
        },
      }),
    });
    const buildGlbWithJson = (doc: object) => {
      let jsonBuf = Buffer.from(JSON.stringify(doc), "utf8");
      const pad = (4 - (jsonBuf.length % 4)) % 4;
      if (pad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(pad, 0x20)]);
      const total = 12 + 8 + jsonBuf.length;
      const out = Buffer.alloc(total);
      out.write("glTF", 0, "ascii");
      out.writeUInt32LE(2, 4);
      out.writeUInt32LE(total, 8);
      out.writeUInt32LE(jsonBuf.length, 12);
      out.writeUInt32LE(0x4e4f534a, 16);
      jsonBuf.copy(out, 20);
      return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    };

    try {
      const gltfWithExternalBuffer = JSON.stringify({
        asset: { version: "2.0" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        buffers: [{ uri: "https://evil.example/buf.bin", byteLength: 36 }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
        accessors: [
          {
            bufferView: 0,
            componentType: 5126,
            count: 3,
            type: "VEC3",
            min: [0, 0, 0],
            max: [1, 1, 1],
          },
        ],
      });
      const glbWithExternalTexture = buildGlbWithJson({
        asset: { version: "2.0" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: {}, material: 0 }] }],
        materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
        textures: [{ source: 0 }],
        images: [{ uri: "https://evil.example/tex.png" }],
      });

      // 1. External buffer via FileLoader in .gltf
      const run1 = createModel3DLoadingManager(entryLocal);
      const loader1 = new GLTFLoader(run1.manager);
      await expect(loader1.parseAsync(gltfWithExternalBuffer, entryLocal)).rejects.toThrow(
        "External 3D model resource blocked",
      );
      expect(run1.hasBlockedResource()).toBe(true);

      // 2. External texture via ImageBitmapLoader in .glb (GLTFLoader catches texture errors,
      //    so verify URL modifier blocked it before fetch() and flipped hasBlockedResource)
      const run2 = createModel3DLoadingManager(entryLocal);
      const loader2 = new GLTFLoader(run2.manager);
      await loader2.parseAsync(glbWithExternalTexture, entryLocal).catch(() => undefined);
      expect(run2.hasBlockedResource()).toBe(true);

      // 3. External texture via TextureLoader/ImageLoader fallback in .glb
      vi.stubGlobal("createImageBitmap", undefined);
      const run3 = createModel3DLoadingManager(entryLocal);
      const loader3 = new GLTFLoader(run3.manager);
      await loader3.parseAsync(glbWithExternalTexture, entryLocal).catch(() => undefined);
      expect(run3.hasBlockedResource()).toBe(true);

      const evilCalls = fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes("evil.example"),
      );
      expect(evilCalls).toHaveLength(0);
      expect(imgSrcSetter).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("pretty-prints valid JSON losslessly with depth bounds and preserves 64-bit ints & duplicate keys", () => {
    expect(formatDataPreview("json", '{"a":1,"b":[2]}')).toBe(
      '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}',
    );
    expect(formatDataPreview("json", "{not-json")).toBe("{not-json");
    expect(formatDataPreview("yaml", "a: 1\nb: 2")).toBe("a: 1\nb: 2");
    expect(formatJsonLossless('{"id":9007199254740993,"price":1.00}')).toBe(
      '{\n  "id": 9007199254740993,\n  "price": 1.00\n}',
    );
    expect(formatJsonLossless('{"k":1,"k":2}')).toBe('{\n  "k": 1,\n  "k": 2\n}');
    const deep = "[".repeat(1000) + "]".repeat(1000);
    expect(formatJsonLossless(deep)).toBe(deep);
  });

  it("renders multi-format previews and MCP artifact fallbacks directly in SolidJS DOM without iframes", async () => {
    const renderer = "virtual:arena-preview-renderer";
    const entry = "virtual:arena-preview-entry";
    const source = `
      import { createElement, render } from "${renderer}";
      import { ArenaPreview, createPreviewBridge } from "/src/components/ArenaPreview.tsx";
      export function mount(props) {
        const root = createElement("div");
        const bridge = createPreviewBridge(() => false);
        const dispose = render(() => ArenaPreview({
          label: "A · Codex",
          loading: false,
          local: true,
          connected: true,
          canPrepare: false,
          startedAt: 0,
          mode: "fit",
          bridge,
          attached: undefined,
          version: 0,
          reserved: [],
          onAttach: () => {},
          onPrepare: () => {},
          onReload: () => {},
          ...props,
        }), root);
        return { root, dispose };
      }
    `;
    const built = await build({
      root: resolve(import.meta.dirname, ".."),
      configFile: false,
      logLevel: "silent",
      resolve: { conditions: ["browser"] },
      plugins: [
        {
          name: "arena-preview-harness",
          enforce: "pre",
          resolveId(id) {
            if (id.endsWith(entry)) return `\0${entry}`;
            if (id === renderer) return `\0${renderer}`;
            if (id.endsWith("/Icon.js") || id === "./Icon.js") {
              return "\0icon-stub";
            }
            if (id.endsWith("/shiki-client.js") || id === "../shiki-client.js") {
              return "\0shiki-stub";
            }
            if (id.endsWith("/PreviewModel3D.js") || id === "./PreviewModel3D.js") {
              return "\0model3d-stub";
            }
            return null;
          },
          load(id) {
            if (id === `\0${entry}`) return source;
            if (id === `\0${renderer}`) return universalRendererSource;
            if (id === "\0icon-stub") return "export function Icon() { return []; }";
            if (id === "\0shiki-stub") {
              return `export function getSharedShikiHighlightClient() {
                return {
                  getCachedHighlight: () => null,
                  highlightLines: async (_lang, lines) => lines.map((l) => [{ content: l }]),
                };
              }`;
            }
            if (id === "\0model3d-stub") {
              return "export default function PreviewModel3D() { return []; }";
            }
            return null;
          },
        },
        solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
      ],
      build: {
        write: false,
        rollupOptions: { output: { inlineDynamicImports: true } },
        lib: { entry, formats: ["es"], fileName: "entry" },
      },
    });
    const output = Array.isArray(built) ? built[0] : built;
    const chunk =
      output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
    if (chunk?.type !== "chunk") throw new Error("Failed to build ArenaPreview harness");
    const { mount } = (await import(
      `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
    )) as {
      mount: (props: Record<string, unknown>) => { root: TestNode; dispose: () => void };
    };

    const cases: {
      result: ArenaPreviewResult | undefined;
      expectTag: string;
      expectText: string;
      extra?: Record<string, unknown>;
    }[] = [
      {
        result: {
          threadId: "a",
          kind: "video",
          entry: "preview.mp4",
          modifiedAt: 1,
          dataUrl: "data:video/mp4;base64,YQ==",
        },
        expectTag: "video",
        expectText: "Video · preview.mp4",
      },
      {
        result: {
          threadId: "a",
          kind: "audio",
          entry: "preview.mp3",
          modifiedAt: 1,
          dataUrl: "data:audio/mpeg;base64,YQ==",
        },
        expectTag: "audio",
        expectText: "Audio · preview.mp3",
      },
      {
        result: {
          threadId: "a",
          kind: "markdown",
          entry: "preview.md",
          modifiedAt: 1,
          text: '# Title\n\n```mermaid\nflowchart TD\nA["Start"] --> B["End"]\n```',
        },
        expectTag: "svg",
        expectText: "Markdown · preview.md",
      },
      {
        result: {
          threadId: "a",
          kind: "diagram",
          entry: "preview.mmd",
          modifiedAt: 1,
          text: 'flowchart TD\nA["Start"] --> B["End"]',
        },
        expectTag: "svg",
        expectText: "Diagram · preview.mmd",
      },
      {
        result: {
          threadId: "a",
          kind: "table",
          format: "csv",
          entry: "preview.csv",
          modifiedAt: 1,
          text: "col1,col2\nval1,val2",
        },
        expectTag: "table",
        expectText: "Table · preview.csv",
      },
      {
        result: {
          threadId: "a",
          kind: "data",
          language: "json",
          entry: "preview.json",
          modifiedAt: 1,
          text: '{"hello":"world"}',
        },
        expectTag: "pre",
        expectText: "Data · preview.json",
      },
      {
        result: { threadId: "a", kind: "unavailable", reason: "missing" },
        expectTag: "div",
        expectText: "Artifact · Demo Report",
        extra: {
          htmlArtifacts: [
            {
              id: "h1",
              kind: "htmlArtifact",
              projectId: "p1",
              threadId: "a",
              turnId: "t1",
              ordinal: 1,
              title: "Demo Report",
              byteLength: 42,
              sha256: "0".repeat(64),
              createdAt: 1,
              untrusted: false,
            } satisfies HtmlArtifactSummary,
          ],
          mediaArtifacts: [
            {
              id: "m1",
              projectId: "p1",
              repoId: null,
              threadId: "a",
              source: { kind: "turn", turnId: "t1" },
              kind: "image",
              mimeType: "image/png",
              relativePath: "out.png",
              label: "Shot",
              sha256: "1".repeat(64),
              byteLength: 100,
              createdAt: 1,
              trustLevel: "trusted",
              availability: "available",
            } satisfies MediaArtifact,
          ],
        },
      },
      {
        result: { threadId: "a", kind: "unavailable", reason: "missing" },
        expectTag: "h2",
        expectText: "Chat reply",
        extra: {
          chatOutput: "# Candidate Answer\n\nHere is the detailed analysis.",
        },
      },
    ];

    vi.stubGlobal("window", { location: { href: "http://127.0.0.1:5173/" } });
    try {
      for (const c of cases) {
        const mounted = mount({ result: c.result, ...(c.extra ?? {}) });
        try {
          expect(collectNodes(mounted.root, (n) => n.tag === "iframe")).toHaveLength(0);
          expect(collectNodes(mounted.root, (n) => n.tag === c.expectTag).length).toBeGreaterThan(
            0,
          );
          expect(getText(mounted.root)).toContain(c.expectText);
        } finally {
          mounted.dispose();
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("omits stale prior-turn replies when latestTurn has no assistant message and keeps Summary file chips clickable when finishSummary equals chat output", async () => {
    const webRoot = resolve(import.meta.dirname, "..");
    const renderer = "virtual:arena-split-renderer";
    const entry = "virtual:arena-split-entry";
    const source = `
      import { createElement, render } from "${renderer}";
      import { ArenaSplitView } from "/src/components/ArenaSplitView.tsx";
      export function mountSplit(props) {
        const root = createElement("div");
        const dispose = render(() => ArenaSplitView(props), root);
        return { root, dispose };
      }
    `;
    const built = await build({
      root: webRoot,
      configFile: false,
      logLevel: "silent",
      resolve: { conditions: ["browser"] },
      plugins: [
        {
          name: "arena-split-harness",
          enforce: "pre",
          resolveId(id) {
            if (id.endsWith(entry)) return `\0${entry}`;
            if (id === renderer) return `\0${renderer}`;
            if (id.endsWith("/Icon.js") || id === "./Icon.js") {
              return "\0icon-stub";
            }
            if (id.endsWith("/shiki-client.js") || id === "../shiki-client.js") {
              return "\0shiki-stub";
            }
            if (id.endsWith("/PreviewModel3D.js") || id === "./PreviewModel3D.js") {
              return "\0model3d-stub";
            }
            return null;
          },
          load(id) {
            if (id === `\0${entry}`) return source;
            if (id === `\0${renderer}`) return universalRendererSource;
            if (id === "\0icon-stub") return "export function Icon() { return []; }";
            if (id === "\0shiki-stub") {
              return `export function getSharedShikiHighlightClient() {
                return {
                  getCachedHighlight: () => null,
                  highlightLines: async (_lang, lines) => lines.map((l) => [{ content: l }]),
                };
              }`;
            }
            if (id === "\0model3d-stub") {
              return "export default function PreviewModel3D() { return []; }";
            }
            return null;
          },
        },
        solidPlugin({ solid: { generate: "universal", moduleName: renderer } }),
      ],
      build: {
        write: false,
        rollupOptions: { output: { inlineDynamicImports: true } },
        lib: { entry, formats: ["es"], fileName: "entry" },
      },
    });
    const output = Array.isArray(built) ? built[0] : built;
    const chunk =
      output && "output" in output ? output.output.find((o) => o.type === "chunk") : null;
    if (chunk?.type !== "chunk") throw new Error("Failed to bundle ArenaSplitView");
    const { mountSplit } = (await import(
      `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`
    )) as {
      mountSplit: (props: Record<string, unknown>) => { root: TestNode; dispose: () => void };
    };

    const onPreviewFile = vi.fn();
    const identicalSummary = "Rendered stem: [mix.flac](file:///repo/mix.flac)";
    const baseThread = (id: string, finishSummary: string | null) => ({
      id,
      projectId: "p1",
      repoId: "r1",
      role: "worker",
      origin: "arena",
      title: id,
      status: "completed",
      arenaGroupId: "ar1",
      parentThreadId: null,
      forkFromSeq: null,
      preferredEngine: "codex",
      preferredModel: null,
      preferredEffort: null,
      remindAt: null,
      finishSummary,
      finishNextSteps: null,
      latestCheckpointSummary: null,
      latestCheckpointRef: null,
      conflictThreadIds: [],
      revision: 1,
      createdAt: 1,
      updatedAt: 2,
    });

    vi.stubGlobal("window", { location: { href: "http://127.0.0.1:5173/" } });
    try {
      // Adopted arena -> Summary only (Preview unavailable).
      // Worker A: latest turn t-a2 has NO assistant message; old turn t-a1 message MUST NOT leak.
      // Worker B: finishSummary equals latest turn t-b1 assistant message with file:// link -> rendered once via MarkdownRenderer with clickable chip!
      const mounted = mountSplit({
        repositories: [
          {
            id: "r1",
            projectId: "p1",
            rootPath: "/repo",
            isPrimary: true,
            defaultBaseBranch: "main",
          },
        ],
        arena: {
          id: "ar1",
          projectId: "p1",
          repoId: "r1",
          baseCommit: "12345678",
          contextVersion: 1,
          prompt: "Compare mixes",
          engines: ["codex", "claude"],
          workerThreadIds: ["w-a", "w-b"],
          status: "adopted",
          winnerThreadId: "w-b",
          createdAt: 1,
          updatedAt: 2,
        },
        threads: {
          "w-a": baseThread("w-a", "Latest turn failed before reply"),
          "w-b": baseThread("w-b", identicalSummary),
        },
        turns: {
          "t-a1": {
            id: "t-a1",
            threadId: "w-a",
            engineSessionId: null,
            triggerKind: "user",
            trustLevel: "trusted",
            status: "completed",
            preambleBlobSha256: null,
            startCheckpointRef: null,
            endCheckpointRef: null,
            errorKind: null,
            errorDetail: null,
            startedAt: 10,
            endedAt: 20,
          },
          "t-a2": {
            id: "t-a2",
            threadId: "w-a",
            engineSessionId: null,
            triggerKind: "user",
            trustLevel: "trusted",
            status: "failed",
            preambleBlobSha256: null,
            startCheckpointRef: null,
            endCheckpointRef: null,
            errorKind: "unknown",
            errorDetail: "boom",
            startedAt: 30,
            endedAt: 40,
          },
          "t-b1": {
            id: "t-b1",
            threadId: "w-b",
            engineSessionId: null,
            triggerKind: "user",
            trustLevel: "trusted",
            status: "completed",
            preambleBlobSha256: null,
            startCheckpointRef: null,
            endCheckpointRef: null,
            errorKind: null,
            errorDetail: null,
            startedAt: 10,
            endedAt: 20,
          },
        },
        diffs: {},
        diffLoading: {},
        safeMode: { active: false, reason: null },
        canPreview: false,
        observePreviews: () => () => {},
        onPreparePreview: () => {},
        items: {
          "m-a1": {
            kind: "message",
            id: "m-a1",
            threadId: "w-a",
            turnId: "t-a1",
            role: "assistant",
            text: "STALE PRIOR TURN REPLY",
            status: "complete",
            createdAt: 15,
          },
          "m-b1": {
            kind: "message",
            id: "m-b1",
            threadId: "w-b",
            turnId: "t-b1",
            role: "assistant",
            text: identicalSummary,
            status: "complete",
            createdAt: 15,
          },
        },
        timeline: {
          "w-a": ["m-a1"],
          "w-b": ["m-b1"],
        },
        wsUrl: "ws://127.0.0.1:4100/ws",
        onOpenInbox: () => {},
        lastError: null,
        isConnected: true,
        canManage: true,
        onBackToChat: () => {},
        onSelectThread: () => {},
        onRequestDiff: () => false,
        onAdoptWinner: () => undefined,
        onDiscardArena: () => undefined,
        onDismissError: () => {},
        onPreviewFile,
      });
      try {
        const text = getText(mounted.root);
        // Finding 4: stale prior-turn reply must NOT appear for w-a
        expect(text).not.toContain("STALE PRIOR TURN REPLY");
        // Finding 5: identical finishSummary/chatOutput renders once via MarkdownRenderer with clickable chip
        expect(text.split("Rendered stem:").length - 1).toBe(1);
        const mixChip = collectNodes(
          mounted.root,
          (n) => n.tag === "button" && getText(n).includes("mix.flac"),
        )[0];
        if (!mixChip) throw new Error("Expected clickable mix.flac chip in Summary");
        (mixChip.props.onClick as () => void)();
        expect(onPreviewFile).toHaveBeenCalledWith({
          path: "/repo/mix.flac",
          line: "",
          githubUrl: null,
        });
      } finally {
        mounted.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
