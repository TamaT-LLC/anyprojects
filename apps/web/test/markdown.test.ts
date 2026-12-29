import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it, vi } from "vitest";
import { type HighlightedLines, resolveShikiLang } from "../src/diff-parser.js";
import type { LocalFileReference } from "../src/file-references.js";
import {
  getAllMarkdownBlocks,
  parseInlineMarkdown,
  parseMarkdownIncremental,
  parseTaskListItem,
} from "../src/markdown.js";
import type { ShikiHighlightClient } from "../src/shiki-client.js";

interface TestTreeNode {
  readonly kind: "element" | "text";
  readonly tag?: string;
  text: string;
  readonly props: Record<string, unknown>;
  readonly children: TestTreeNode[];
  parent: TestTreeNode | null;
}

interface MarkdownTestHarness {
  readonly root: TestTreeNode;
  readonly setText: (next: string) => void;
  readonly setStreaming: (next: boolean) => void;
  readonly loads: string[];
  readonly enablePreview: (language: string, open: (action: unknown) => Promise<unknown>) => void;
  readonly ready: () => void;
  readonly dispose: () => void;
}

function collectElementsByTag(
  node: TestTreeNode,
  tag: string,
  out: TestTreeNode[] = [],
): TestTreeNode[] {
  if (node.kind === "element" && node.tag === tag) {
    out.push(node);
  }
  for (const child of node.children) {
    collectElementsByTag(child, tag, out);
  }
  return out;
}

function getTextContent(node: TestTreeNode): string {
  if (node.kind === "text") return node.text;
  return node.children.map(getTextContent).join("");
}

async function mountMarkdownRendererInSolid(
  initialText: string,
  initialStreaming = true,
  highlightClient?: ShikiHighlightClient,
  resolveFileReferenceUrl?: (file: LocalFileReference) => string | null,
): Promise<MarkdownTestHarness> {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const webRoot = resolve(testDir, "..");
  const rendererPath = resolve(webRoot, "src/components/MarkdownRenderer.tsx");
  const universalModuleId = "virtual:test-universal-renderer";
  const resolvedUniversalId = "\0test-universal-renderer";
  const entryModuleId = "virtual:test-markdown-entry";
  const resolvedEntryId = "\0test-markdown-entry";
  const shikiStubId = "\0test-markdown-shiki-stub";

  const universalRendererSource = `
    import { createRenderer } from "solid-js/universal";
    const renderer = createRenderer({
      createElement(tag) {
        return { showModal(){this.props.open=true}, querySelector(){return null}, kind: "element", tag, text: "", props: {}, children: [], parent: null };
      },
      createTextNode(value) {
        return { kind: "text", text: String(value), props: {}, children: [], parent: null };
      },
      replaceText(node, value) {
        node.text = String(value);
      },
      setProperty(node, name, value) {
        node.props[name] = value;
      },
      insertNode(parent, node, anchor) {
        if (node.parent) {
          const prevIdx = node.parent.children.indexOf(node);
          if (prevIdx !== -1) node.parent.children.splice(prevIdx, 1);
        }
        node.parent = parent;
        if (anchor) {
          const idx = parent.children.indexOf(anchor);
          if (idx !== -1) {
            parent.children.splice(idx, 0, node);
            return;
          }
        }
        parent.children.push(node);
      },
      isTextNode(node) {
        return node.kind === "text";
      },
      removeNode(parent, node) {
        const idx = parent.children.indexOf(node);
        if (idx !== -1) parent.children.splice(idx, 1);
        node.parent = null;
      },
      getParentNode(node) {
        return node.parent ?? undefined;
      },
      getFirstChild(node) {
        return node.children[0];
      },
      getNextSibling(node) {
        const parent = node.parent;
        if (!parent) return undefined;
        const idx = parent.children.indexOf(node);
        return idx >= 0 ? parent.children[idx + 1] : undefined;
      },
    });
    export const {
      render,
      effect,
      memo,
      createComponent,
      createElement,
      createTextNode,
      insertNode,
      insert,
      spread,
      setProp,
      mergeProps,
      use,
    } = renderer;
  `;

  const entrySource = `
    import { createRoot, createSignal } from "solid-js";
    import { createComponent, createElement, insert } from ${JSON.stringify(universalModuleId)};
    import { MarkdownRenderer } from ${JSON.stringify(rendererPath)};

    import {MediaUiContext} from ${JSON.stringify(resolve(webRoot, "src/components/MediaGallery.tsx"))};
    import { SharedFilePreview } from ${JSON.stringify(resolve(webRoot, "src/components/SharedFilePreview.tsx"))};
    import { resetLocaleForTests } from ${JSON.stringify(resolve(webRoot, "src/i18n/index.ts"))};

    export function mount(initialText, initialStreaming, highlightClient, resolveFileReferenceUrl) {
      let dispose = () => {};
      const root = createElement("div");
      const loads=[];
      const [preview,setPreview]=createSignal();
      const [status,setStatus]=createSignal("syncing");
      const [target,setTarget]=createSignal();
      const enablePreview=(language,open)=>{
        resetLocaleForTests(language);
        setPreview(()=>open);
      };
      const [text, setText] = createSignal(initialText);
      const [streaming, setStreaming] = createSignal(initialStreaming);
      createRoot((d) => {
        dispose = d;
        insert(
          root,
          createComponent(MarkdownRenderer, {
            get text() {
              return text();
            },
            get streaming() {
              return streaming();
            },
            get onPreviewFile(){return preview()?setTarget:undefined;},
            highlightClient,
            resolveFileReferenceUrl,
          }),
        );
        const portal=createElement("div");
        root.children.push(portal);
        portal.parent=root;
        insert(portal,()=>target() && createComponent(MediaUiContext.Provider,{
 value:{mediaDeliveryMode:()=>"e2ee_chunk",mediaSession:{
 registerMountedView:()=>()=>{},reveal:()=>{}, isRevealed:()=>false,canAutoLoad:()=>false,
 loadArtifact:async(artifact,options)=>{loads.push(artifact.id);return {status:"ready",url:options.openTarget.path}}
 }},
 get children(){return createComponent(SharedFilePreview,{
          target:target(), projectId:"project",get status(){return status();},onOpen:preview(),onClose:()=>setTarget(undefined)
 });}
        }));
      });
      return { root,loads, setText, setStreaming, dispose,enablePreview,ready:()=>setStatus("ready") };
    }
  `;

  const result = await build({
    root: webRoot,
    configFile: false,
    logLevel: "silent",
    resolve: {
      conditions: ["browser"],
    },
    plugins: [
      {
        name: "markdown-test-virtual-modules",
        enforce: "pre",
        resolveId(id) {
          if (id === "./Icon.js") return "\0test-chip-icon";
          if (id === entryModuleId || id.endsWith(entryModuleId)) return resolvedEntryId;
          if (id === universalModuleId || id.endsWith(universalModuleId)) {
            return resolvedUniversalId;
          }
          if (id === "../shiki-client.js" || id.endsWith("/shiki-client.js")) {
            return shikiStubId;
          }
          return null;
        },
        load(id) {
          if (id === "\0test-chip-icon") return "export const Icon = () => null";
          if (id === resolvedUniversalId) return universalRendererSource;
          if (id === resolvedEntryId) return entrySource;
          if (id === shikiStubId) {
            return `
              export function getSharedShikiHighlightClient() {
                return {
                  getCachedHighlight: () => undefined,
                  highlightLines: async (_lang, lines) => lines.map((l) => [{ content: l }]),
                  dispose: () => {},
                };
              }
            `;
          }
          return null;
        },
      },
      solidPlugin({
        solid: {
          generate: "universal",
          moduleName: universalModuleId,
        },
      }),
    ],
    build: {
      write: false,
      minify: false,
      sourcemap: false,
      lib: {
        entry: entryModuleId,
        formats: ["es"],
      },
    },
  });

  const outputs = Array.isArray(result) ? result : [result];
  const firstOutput = outputs[0];
  if (!firstOutput || !("output" in firstOutput)) {
    throw new Error("Expected RollupOutput from Vite in-memory build");
  }
  const chunk = firstOutput.output.find((item) => item.type === "chunk");
  if (chunk?.type !== "chunk") {
    throw new Error("Expected JS chunk from Vite in-memory build");
  }
  const modUrl = `data:text/javascript;base64,${Buffer.from(chunk.code, "utf8").toString("base64")}`;
  const mod = (await import(modUrl)) as {
    readonly mount: (
      text: string,
      streaming: boolean,
      highlightClient?: ShikiHighlightClient,
      resolveFileReferenceUrl?: (file: LocalFileReference) => string | null,
    ) => MarkdownTestHarness;
  };
  return mod.mount(initialText, initialStreaming, highlightClient, resolveFileReferenceUrl);
}

describe("Incremental Zero-Layout-Shift Markdown Parser", () => {
  it("HTML フェンスはコード表示に限定しプレビューを作らない", async () => {
    const body = "<script>document.title='test'</script>";
    const harness = await mountMarkdownRendererInSolid(["```html", body, "```"].join("\n"), false);
    try {
      expect(getTextContent(harness.root)).toContain(body);
      expect(collectElementsByTag(harness.root, "iframe")).toHaveLength(0);
      expect(collectElementsByTag(harness.root, "script")).toHaveLength(0);
    } finally {
      harness.dispose();
    }
  });

  it("preserves sealed block object references across streaming appends", () => {
    const s1 = parseMarkdownIncremental(undefined, "# Title\n\nFirst para");
    expect(s1.sealedBlocks).toHaveLength(1);
    expect(s1.sealedBlocks[0]?.type).toBe("heading");
    expect(s1.tailBlocks).toHaveLength(1);
    expect(s1.tailBlocks[0]?.type).toBe("paragraph");

    const headingRef = s1.sealedBlocks[0];

    // Append more to the first paragraph + start a code block
    const s2 = parseMarkdownIncremental(
      s1,
      "# Title\n\nFirst paragraph done.\n\n```ts\nconst x = 1;",
    );
    expect(s2.sealedBlocks[0]).toBe(headingRef); // Exact same sealed reference
    expect(s2.sealedBlocks).toHaveLength(2);
    expect(s2.tailBlocks).toHaveLength(1);
    expect(s2.tailBlocks[0]).toMatchObject({
      type: "code",
      lang: "ts",
      code: "const x = 1;",
      closed: false,
    });

    const paraRef = s2.sealedBlocks[1];

    // Close the code block and add a trailing list
    const s3 = parseMarkdownIncremental(
      s2,
      "# Title\n\nFirst paragraph done.\n\n```ts\nconst x = 1;\n```\n\n- item a\n- item b",
    );
    expect(s3.sealedBlocks[0]).toBe(headingRef);
    expect(s3.sealedBlocks[1]).toBe(paraRef);
    expect(s3.sealedBlocks).toHaveLength(3);
    expect(s3.sealedBlocks[2]).toMatchObject({
      type: "code",
      lang: "ts",
      closed: true,
    });

    const all = getAllMarkdownBlocks(s3);
    expect(all).toHaveLength(4);
    expect(all[3]).toMatchObject({
      type: "list",
      ordered: false,
      items: ["item a", "item b"],
    });
  });

  it("parses inline code, bold, italic, and rejects unsafe javascript: URLs", () => {
    const tokens = parseInlineMarkdown(
      "Use `pnpm test` for **strict** *checks* and [docs](https://example.com) not [xss](javascript:alert(1)).",
    );
    expect(tokens).toEqual([
      { type: "text", value: "Use " },
      { type: "code", value: "pnpm test" },
      { type: "text", value: " for " },
      { type: "strong", value: "strict" },
      { type: "text", value: " " },
      { type: "em", value: "checks" },
      { type: "text", value: " and " },
      { type: "link", label: "docs", href: "https://example.com" },
      { type: "text", value: " not [xss](javascript:alert(1))." },
    ]);
  });

  it("renders a streamed local file reference as a GitHub copy or a host-path action, never a file navigation", async () => {
    const seed = "確認: [`画面.ts`](file:///host/repo/ui.ts#L12-L19";
    const harness = await mountMarkdownRendererInSolid(seed, true, undefined, (file) =>
      file.path === "/host/repo/ui.ts"
        ? "https://github.com/acme/demo/blob/HEAD/ui.ts#L12-L19"
        : null,
    );
    try {
      expect(collectElementsByTag(harness.root, "a")).toHaveLength(0);
      harness.setText(
        `${seed})、[設定](file:///host/settings.txt)、[その他](data:text/html,plain)。`,
      );
      const links = collectElementsByTag(harness.root, "a");
      expect(links.map((node) => node.props["href"])).toEqual([
        "https://github.com/acme/demo/blob/HEAD/ui.ts#L12-L19",
      ]);
      expect(getTextContent(links[0] ?? harness.root)).toContain("ui.ts#L12-L19");
      expect(getTextContent(harness.root)).not.toContain("file://");
      expect(getTextContent(harness.root)).toContain("[その他](data:text/html,plain)");
      const toggle = collectElementsByTag(harness.root, "button").find(
        (node) => getTextContent(node) === "settings.txt",
      );
      if (!toggle) throw new Error("Path action not rendered");
      expect(getTextContent(harness.root)).not.toContain("/host/settings.txt");
      (toggle.props["onClick"] as () => void)();
      expect(getTextContent(harness.root)).toContain("/host/settings.txt");
      expect(collectElementsByTag(harness.root, "a")).toHaveLength(1);
      const copy = collectElementsByTag(harness.root, "button").find(
        (node) => getTextContent(node) === "Copy path",
      );
      if (!copy) throw new Error("Copy-path action not rendered");
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      (copy.props["onClick"] as () => void)();
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledWith("/host/settings.txt");
      expect(getTextContent(harness.root)).toContain("Copied");
    } finally {
      vi.unstubAllGlobals();
      harness.dispose();
    }
  });

  it.each(["ja", "en"])(
    "%s でチップの動画を直接読み込み、未信頼なら開示を待ち、対象外なら理由を示す",
    async (language) => {
      const harness = await mountMarkdownRendererInSolid(
        "[movie.mp4](file:///repo/movie.mp4)",
        false,
      );
      vi.stubGlobal("document", {
        documentElement: {},
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
      try {
        const target = { kind: "project_file", projectId: "project", path: "/repo/movie.mp4" };
        const artifact = {
          id: "movie",
          kind: "video",
          mimeType: "video/mp4",
          relativePath: "movie.mp4",
          byteLength: 123,
          availability: "available",
          trustLevel: "trusted",
        };
        const open = vi
          .fn()
          .mockResolvedValueOnce({ kind: "media", artifact, target })
          .mockResolvedValueOnce({
            kind: "media",
            artifact: {
              ...artifact,
              id: "worker-clip",
              threadId: "worker",
              trustLevel: "untrusted",
            },
            target,
          })
          .mockResolvedValueOnce({ kind: "unavailable", reason: "outside_project" });
        harness.enablePreview(language, open);
        harness.ready();
        const click = (label: string) => {
          const b = collectElementsByTag(harness.root, "button").find(
            (n) => getTextContent(n) === label,
          );
          if (!b) throw new Error(label);
          (b.props["onClick"] as () => void)();
        };
        const close = language === "ja" ? "閉じる" : "Close";
        click("movie.mp4");
        await vi.waitFor(() =>
          expect(collectElementsByTag(harness.root, "video")[0]?.props["src"]).toBe(target.path),
        );
        click(close);
        click("movie.mp4");
        await Promise.resolve();
        expect(collectElementsByTag(harness.root, "video")).toHaveLength(0);
        const gate = collectElementsByTag(harness.root, "button").find(
          (n) => n.props["data-untrusted-media-gate"] === "true",
        );
        if (!gate) throw new Error("開示ボタンがありません");
        expect(harness.loads).toEqual(["movie"]);
        (gate.props["onClick"] as () => void)();
        await vi.waitFor(() => expect(collectElementsByTag(harness.root, "video")).toHaveLength(1));
        expect(harness.loads).toEqual(["movie", "worker-clip"]);
        click(close);
        click("movie.mp4");
        await Promise.resolve();
        expect(getTextContent(harness.root)).toContain(
          language === "ja"
            ? "このファイルはプロジェクト外の場所にあるためリモートプレビューできません。"
            : "This file is outside the project folder and cannot be previewed remotely.",
        );
      } finally {
        harness.dispose();
        vi.unstubAllGlobals();
      }
    },
  );
  it.each(["ja", "en"])("%s で単一チップから同期待機後に行範囲を開く", async (language) => {
    const harness = await mountMarkdownRendererInSolid(
      "[main.ts](file:///repo/main.ts#L12-L15)",
      false,
      undefined,
      () => "https://github.com/example/repo/blob/HEAD/main.ts",
    );
    vi.stubGlobal("document", {
      documentElement: {},
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    try {
      const open = vi.fn().mockResolvedValue({
        kind: "direct",
        file: {
          path: "/repo/main.ts",
          relativePath: "main.ts",
          text: "a\nb\nc\nd\ne\nf",
          startLine: 11,
          totalLines: 200,
          truncated: true,
          modifiedAt: 1,
        },
      });
      harness.enablePreview(language, open);
      const buttons = collectElementsByTag(harness.root, "button");
      expect(buttons).toHaveLength(1);
      expect(collectElementsByTag(harness.root, "a")).toHaveLength(0);
      expect(getTextContent(harness.root)).toBe("main.ts#L12-L15");
      if (!buttons[0]) throw new Error("ファイルチップがありません");
      (buttons[0].props["onClick"] as () => void)();
      expect(collectElementsByTag(harness.root, "dialog")[0]?.props["open"]).toBe(true);
      expect(getTextContent(harness.root)).toContain(
        language === "ja" ? "同期完了を待機中…" : "Waiting for sync…",
      );
      expect(open).not.toHaveBeenCalled();
      harness.ready();
      await Promise.resolve();
      expect(open).toHaveBeenCalledExactlyOnceWith({
        kind: "open",
        projectId: "project",
        path: "/repo/main.ts",
        line: 12,
        endLine: 15,
      });
      expect(getTextContent(harness.root)).toContain(
        language === "ja" ? "全 200 行中 11–16 行を表示" : "Showing lines 11–16 of 200",
      );
      expect(
        collectElementsByTag(harness.root, "span")
          .filter((n) => n.props["data-highlighted-line"] === "true")
          .map(getTextContent),
      ).toEqual(["12b", "13c", "14d", "15e"]);
      expect(collectElementsByTag(harness.root, "a")).toHaveLength(1);
    } finally {
      harness.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("renders typed 12px file-kind icons and split filename/line spans while preserving chip textContent", async () => {
    const md = [
      "動画 [demo](file:///repo/anyprojects-v0.1.0-x-launch.MP4)、",
      "画像 [shot](file:///repo/screen.webp)、",
      "音声 [clip](file:///repo/voice.m4a)、",
      "コード [ChatTimeline.tsx](file:///repo/src/ChatTimeline.tsx#L1593-L1602)、",
      "SVG [logo.svg](file:///repo/logo.svg)、",
      "ドットファイル [.gitignore](file:///repo/.gitignore)。",
    ].join("");
    const harness = await mountMarkdownRendererInSolid(md, false, undefined, (file) =>
      file.path.endsWith(".tsx")
        ? "https://github.com/acme/demo/blob/HEAD/src/ChatTimeline.tsx#L1593-L1602"
        : null,
    );
    try {
      const buttons = collectElementsByTag(harness.root, "button");
      const links = collectElementsByTag(harness.root, "a");
      expect(buttons).toHaveLength(5);
      expect(links).toHaveLength(1);

      // Chips do not carry ap-md-inline-code so they stay visually distinct from static <code>
      for (const chip of [...buttons, ...links]) {
        expect(chip.props["class"]).toBe("ap-md-file-chip");
      }

      const svgs = collectElementsByTag(harness.root, "svg");
      expect(svgs.map((svg) => svg.props["data-file-chip-kind"])).toEqual([
        "video",
        "image",
        "audio",
        "file",
        "file",
        "file",
      ]);
      for (const svg of svgs) {
        expect(svg.props["width"]).toBe("12");
        expect(svg.props["height"]).toBe("12");
        expect(svg.props["aria-hidden"]).toBe("true");
      }

      // Line suffix is rendered in its own muted span while overall textContent stays intact
      const tsxLink = links[0];
      if (!tsxLink) throw new Error("Expected GitHub link chip");
      expect(getTextContent(tsxLink)).toBe("ChatTimeline.tsx#L1593-L1602 ↗");
      const nameSpans = collectElementsByTag(tsxLink, "span").filter(
        (n) => n.props["class"] === "ap-md-file-chip-name",
      );
      const lineSpans = collectElementsByTag(tsxLink, "span").filter(
        (n) => n.props["class"] === "ap-md-file-chip-line",
      );
      expect(nameSpans.map(getTextContent)).toEqual(["ChatTimeline.tsx"]);
      expect(lineSpans.map(getTextContent)).toEqual(["#L1593-L1602"]);

      // Chips without line numbers do not render a line suffix span
      const videoBtn = buttons[0];
      if (!videoBtn) throw new Error("Expected video chip button");
      expect(getTextContent(videoBtn)).toBe("anyprojects-v0.1.0-x-launch.MP4");
      expect(
        collectElementsByTag(videoBtn, "span").filter(
          (n) => n.props["class"] === "ap-md-file-chip-line",
        ),
      ).toHaveLength(0);
    } finally {
      harness.dispose();
    }
  });

  it("handles tail rewrites, sealed-prefix edits, plain-text fast path, and CRLF cleanly", () => {
    const s1 = parseMarkdownIncremental(undefined, "# Heading\r\n\r\nDraft tail");
    expect(s1.sealedBlocks).toHaveLength(1);
    const sealedRef = s1.sealedBlocks[0];

    // Tail rewritten while sealed prefix stays intact -> preserves sealed block reference
    const s2 = parseMarkdownIncremental(s1, "# Heading\r\n\r\nRewritten");
    expect(s2.sealedBlocks).toBe(s1.sealedBlocks);
    expect(s2.sealedBlocks[0]).toBe(sealedRef);
    expect(s2.tailBlocks).toHaveLength(1);
    expect(s2.tailBlocks[0]).toMatchObject({ type: "paragraph", text: "Rewritten" });

    // Sealed prefix itself edited -> triggers full re-parse accurately
    const s3 = parseMarkdownIncremental(s2, "# Updated Heading\r\n\r\nRewritten");
    expect(s3.sealedBlocks[0]).not.toBe(sealedRef);
    expect(s3.sealedBlocks[0]).toMatchObject({ type: "heading", text: "Updated Heading" });

    // Plain inline text fast path and empty input
    expect(parseInlineMarkdown("")).toEqual([]);
    expect(parseInlineMarkdown("Plain text without formatting")).toEqual([
      { type: "text", value: "Plain text without formatting" },
    ]);
  });

  it("switches rendered list element between ul and ol in Solid 1.9.20 when trailing list ordered state toggles", async () => {
    const harness = await mountMarkdownRendererInSolid("- one", true);
    try {
      expect(collectElementsByTag(harness.root, "ul")).toHaveLength(1);
      expect(collectElementsByTag(harness.root, "ol")).toHaveLength(0);
      expect(collectElementsByTag(harness.root, "li").map(getTextContent)).toEqual(["one"]);

      // Switching the trailing list block from unordered to ordered must replace <ul> with <ol>
      harness.setText("1. two");
      expect(collectElementsByTag(harness.root, "ul")).toHaveLength(0);
      expect(collectElementsByTag(harness.root, "ol")).toHaveLength(1);
      expect(collectElementsByTag(harness.root, "li").map(getTextContent)).toEqual(["two"]);

      // Switching back from ordered to unordered must replace <ol> with <ul>
      harness.setText("- three");
      const ulNodes = collectElementsByTag(harness.root, "ul");
      expect(ulNodes).toHaveLength(1);
      expect(collectElementsByTag(harness.root, "ol")).toHaveLength(0);
      expect(collectElementsByTag(harness.root, "li").map(getTextContent)).toEqual(["three"]);
      const ulNodeRef = ulNodes[0];

      // Appending to the same unordered list preserves the <ul> node without remounting
      harness.setText("- three\n- four");
      expect(collectElementsByTag(harness.root, "ul")[0]).toBe(ulNodeRef);
      expect(collectElementsByTag(harness.root, "li").map(getTextContent)).toEqual([
        "three",
        "four",
      ]);

      // Sealed prefix stays intact while trailing list switches ul -> ol
      harness.setText("# Title\n\n- bullet");
      const sealedHeading = harness.root.children[0]?.children[0];
      expect(collectElementsByTag(harness.root, "ul")).toHaveLength(1);
      expect(collectElementsByTag(harness.root, "ol")).toHaveLength(0);

      harness.setText("# Title\n\n1. numbered");
      expect(harness.root.children[0]?.children[0]).toBe(sealedHeading);
      expect(collectElementsByTag(harness.root, "ul")).toHaveLength(0);
      expect(collectElementsByTag(harness.root, "ol")).toHaveLength(1);
      expect(collectElementsByTag(harness.root, "li").map(getTextContent)).toEqual(["numbered"]);
    } finally {
      harness.dispose();
    }
  });

  it("handles multi-line code blocks/paragraphs with CRLF cleanly and reuses unchanged inline token elements during streaming", async () => {
    // 1. Multi-line fenced code block + paragraph CRLF normalization & incremental sealed reuse
    const codeLines = Array.from({ length: 120 }, (_, i) => `const line_${i} = ${i};`);
    const initial = `# Intro\r\n\r\nLine A\r\nLine B\r\n\r\n\`\`\`ts\r\n${codeLines.slice(0, 60).join("\r\n")}`;
    const s1 = parseMarkdownIncremental(undefined, initial);
    expect(s1.sealedBlocks).toHaveLength(2);
    expect(s1.sealedBlocks[1]).toMatchObject({ type: "paragraph", text: "Line A\nLine B" });
    expect(s1.tailBlocks[0]).toMatchObject({
      type: "code",
      lang: "ts",
      code: codeLines.slice(0, 60).join("\n"),
      closed: false,
    });

    const appended = `${initial}\r\n${codeLines.slice(60).join("\r\n")}\r\n\`\`\`\r\n`;
    const s2 = parseMarkdownIncremental(s1, appended);
    expect(s2.sealedBlocks[0]).toBe(s1.sealedBlocks[0]);
    expect(s2.sealedBlocks[1]).toBe(s1.sealedBlocks[1]);
    expect(s2.sealedBlocks).toHaveLength(3);
    expect(s2.sealedBlocks[2]).toMatchObject({
      type: "code",
      lang: "ts",
      code: codeLines.join("\n"),
      closed: true,
    });

    // 2. Structural sharing in MarkdownRenderer preserves leading <code> and <strong> elements while trailing text streams
    const harness = await mountMarkdownRendererInSolid(
      "Run `pnpm check` and **verify** stream",
      true,
    );
    try {
      const codeBefore = collectElementsByTag(harness.root, "code")[0];
      const strongBefore = collectElementsByTag(harness.root, "strong")[0];
      expect(codeBefore).toBeDefined();
      expect(strongBefore).toBeDefined();

      harness.setText("Run `pnpm check` and **verify** streaming delta 123");
      expect(collectElementsByTag(harness.root, "code")[0]).toBe(codeBefore);
      expect(collectElementsByTag(harness.root, "strong")[0]).toBe(strongBefore);
      expect(getTextContent(harness.root)).toContain("streaming delta 123");
    } finally {
      harness.dispose();
    }

    // 3. Trailing whitespace without newline must not prematurely seal list/blockquote/paragraph blocks
    const fullList = "1. foo\n   - bar\n2. baz";
    const chunked1 = parseMarkdownIncremental(undefined, "1. foo\n   ");
    expect(chunked1.sealedBlocks).toHaveLength(0);
    const chunked2 = parseMarkdownIncremental(chunked1, fullList);
    expect(getAllMarkdownBlocks(chunked2)).toEqual(
      getAllMarkdownBlocks(parseMarkdownIncremental(undefined, fullList)),
    );

    const fullPara = "First line\n   second line";
    const pChunk1 = parseMarkdownIncremental(undefined, "First line\n   ");
    expect(pChunk1.sealedBlocks).toHaveLength(0);
    const pChunk2 = parseMarkdownIncremental(pChunk1, fullPara);
    expect(getAllMarkdownBlocks(pChunk2)).toEqual(
      getAllMarkdownBlocks(parseMarkdownIncremental(undefined, fullPara)),
    );

    const fullQuote = "> line one\n  > line two";
    const qChunk1 = parseMarkdownIncremental(undefined, "> line one\n  ");
    expect(qChunk1.sealedBlocks).toHaveLength(0);
    const qChunk2 = parseMarkdownIncremental(qChunk1, fullQuote);
    expect(getAllMarkdownBlocks(qChunk2)).toEqual(
      getAllMarkdownBlocks(parseMarkdownIncremental(undefined, fullQuote)),
    );

    // 4. Incomplete non-matching trailing list/HR lines ("1. a\n2", "- a\n-", "hello\n---") must not split blocks
    const olFull = "1. a\n2. b";
    const olPartial = parseMarkdownIncremental(undefined, "1. a\n2");
    expect(olPartial.sealedBlocks).toHaveLength(0);
    const olResumed = parseMarkdownIncremental(olPartial, olFull);
    expect(getAllMarkdownBlocks(olResumed)).toEqual(
      getAllMarkdownBlocks(parseMarkdownIncremental(undefined, olFull)),
    );

    const ulFull = "- a\n- b";
    const ulPartial = parseMarkdownIncremental(undefined, "- a\n-");
    expect(ulPartial.sealedBlocks).toHaveLength(0);
    const ulResumed = parseMarkdownIncremental(ulPartial, ulFull);
    expect(getAllMarkdownBlocks(ulResumed)).toEqual(
      getAllMarkdownBlocks(parseMarkdownIncremental(undefined, ulFull)),
    );

    const hrNotRuleFull = "hello\n---foo";
    const hrPartial = parseMarkdownIncremental(undefined, "hello\n---");
    expect(hrPartial.sealedBlocks).toHaveLength(0);
    const hrResumed = parseMarkdownIncremental(hrPartial, hrNotRuleFull);
    expect(getAllMarkdownBlocks(hrResumed)).toEqual(
      getAllMarkdownBlocks(parseMarkdownIncremental(undefined, hrNotRuleFull)),
    );

    // 5. Loose ordered lists separated by blank lines preserve their starting ordinal (`start`)
    const looseOl = getAllMarkdownBlocks(
      parseMarkdownIncremental(undefined, "1. Step one\n\n2. Step two\n\n3. Step three"),
    );
    expect(looseOl).toMatchObject([
      { type: "list", ordered: true, items: ["Step one"] },
      { type: "list", ordered: true, start: 2, items: ["Step two"] },
      { type: "list", ordered: true, start: 3, items: ["Step three"] },
    ]);

    // 6. Info-string attributes (` ```ts title="a.ts" `) and indented fences inside lists parse
    //    identically in full and streaming modes without swallowing following prose.
    const attrFenceMd = '```ts title="a.ts"\nconst a = 1;\n```\nFollowing prose.';
    const attrFull = getAllMarkdownBlocks(parseMarkdownIncremental(undefined, attrFenceMd));
    expect(attrFull).toMatchObject([
      { type: "code", lang: "ts", code: "const a = 1;", closed: true },
      { type: "paragraph", text: "Following prose." },
    ]);
    let attrState: ReturnType<typeof parseMarkdownIncremental> | undefined;
    for (let i = 1; i <= attrFenceMd.length; i += 3) {
      attrState = parseMarkdownIncremental(attrState, attrFenceMd.slice(0, i));
    }
    attrState = parseMarkdownIncremental(attrState, attrFenceMd);
    expect(getAllMarkdownBlocks(attrState)).toEqual(attrFull);

    const indentedListFenceMd = "1. Install\n   ```bash\n   npm i\n   npm test\n   ```\n2. Done";
    const listFenceFull = getAllMarkdownBlocks(
      parseMarkdownIncremental(undefined, indentedListFenceMd),
    );
    expect(listFenceFull).toMatchObject([
      { type: "list", ordered: true, items: ["Install"], closed: true },
      { type: "code", lang: "bash", code: "npm i\nnpm test", closed: true },
      { type: "list", ordered: true, start: 2, items: ["Done"] },
    ]);
    let listFenceState: ReturnType<typeof parseMarkdownIncremental> | undefined;
    for (let i = 1; i <= indentedListFenceMd.length; i += 2) {
      listFenceState = parseMarkdownIncremental(listFenceState, indentedListFenceMd.slice(0, i));
    }
    listFenceState = parseMarkdownIncremental(listFenceState, indentedListFenceMd);
    expect(getAllMarkdownBlocks(listFenceState)).toEqual(listFenceFull);
  });

  it("parses GFM pipe tables with alignments, escapes, code spans, normalization, and streaming convergence", () => {
    const md = [
      "| Name | Align | Score | Notes |",
      "| :--- | :---: | ---: | --- |",
      "| **Alpha** | center | 98 | uses `a | b` pipe |",
      "| Beta \\| 2 | mid | 75 | extra | ignored |",
      "| Short | only-two |",
      "",
      "After table.",
    ].join("\n");

    const full = getAllMarkdownBlocks(parseMarkdownIncremental(undefined, md));
    expect(full).toMatchObject([
      {
        type: "table",
        headers: ["Name", "Align", "Score", "Notes"],
        alignments: ["left", "center", "right", null],
        rows: [
          ["**Alpha**", "center", "98", "uses `a | b` pipe"],
          ["Beta | 2", "mid", "75", "extra"],
          ["Short", "only-two", "", ""],
        ],
        closed: true,
      },
      { type: "paragraph", text: "After table." },
    ]);

    // Streaming at every single character converges identically to full parse
    let state: ReturnType<typeof parseMarkdownIncremental> | undefined;
    for (let i = 1; i <= md.length; i += 1) {
      state = parseMarkdownIncremental(state, md.slice(0, i));
    }
    expect(getAllMarkdownBlocks(state ?? parseMarkdownIncremental(undefined, ""))).toEqual(full);
    const sealedTableRef = state?.sealedBlocks[0];
    expect(sealedTableRef?.type).toBe("table");

    // Appending after the sealed table preserves its reference
    const extended = parseMarkdownIncremental(state, `${md} More text.`);
    expect(extended.sealedBlocks[0]).toBe(sealedTableRef);

    // Table without outer pipes & header-only table
    const compact = getAllMarkdownBlocks(
      parseMarkdownIncremental(undefined, "Key | Value\n--- | ---:\nfoo | 1"),
    );
    expect(compact).toMatchObject([
      {
        type: "table",
        headers: ["Key", "Value"],
        alignments: [null, "right"],
        rows: [["foo", "1"]],
      },
    ]);

    const headerOnly = getAllMarkdownBlocks(
      parseMarkdownIncremental(undefined, "| Only | Header |\n| --- | --- |"),
    );
    expect(headerOnly).toMatchObject([
      { type: "table", headers: ["Only", "Header"], alignments: [null, null], rows: [] },
    ]);

    // Column mismatch is not a table; partial delimiter does not prematurely seal preceding paragraph
    const mismatchPartial = parseMarkdownIncremental(undefined, "Intro\n| a | b |\n| --- | ---");
    expect(mismatchPartial.sealedBlocks).toHaveLength(0);
    const mismatchFull = "Intro\n| a | b |\n| --- | --- | ---\n";
    expect(getAllMarkdownBlocks(parseMarkdownIncremental(mismatchPartial, mismatchFull))).toEqual(
      getAllMarkdownBlocks(parseMarkdownIncremental(undefined, mismatchFull)),
    );
    expect(getAllMarkdownBlocks(parseMarkdownIncremental(undefined, mismatchFull))).toMatchObject([
      { type: "paragraph" },
    ]);

    // Paragraph directly followed by table splits cleanly and converges when streamed;
    // a trailing line without a newline ("Done") keeps the table unsealed until terminated.
    const tightPartial = "Summary:\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\nNext | 3\nDone";
    expect(getAllMarkdownBlocks(parseMarkdownIncremental(undefined, tightPartial))).toMatchObject([
      { type: "paragraph", text: "Summary:", closed: true },
      { type: "table", closed: false },
      { type: "paragraph", text: "Done", closed: false },
    ]);

    const tightMd = `${tightPartial}\n`;
    const tightFull = getAllMarkdownBlocks(parseMarkdownIncremental(undefined, tightMd));
    expect(tightFull).toMatchObject([
      { type: "paragraph", text: "Summary:", closed: true },
      {
        type: "table",
        headers: ["Col A", "Col B"],
        rows: [
          ["1", "2"],
          ["Next", "3"],
        ],
        closed: true,
      },
      { type: "paragraph", text: "Done" },
    ]);
    let tightState: ReturnType<typeof parseMarkdownIncremental> | undefined;
    for (let i = 1; i <= tightMd.length; i += 1) {
      tightState = parseMarkdownIncremental(tightState, tightMd.slice(0, i));
    }
    expect(getAllMarkdownBlocks(tightState ?? parseMarkdownIncremental(undefined, ""))).toEqual(
      tightFull,
    );
  });

  it("parses nested lists, task list items, indented/closed headings, and extended inline syntax safely", () => {
    const nestedMd = [
      "  ## Section Title ##",
      "",
      "1. First",
      "   - Sub A",
      "     - Sub A1",
      "   - [x] Done task",
      "2. [ ] Open task",
    ].join("\n");
    const nestedFull = getAllMarkdownBlocks(parseMarkdownIncremental(undefined, nestedMd));
    expect(nestedFull).toMatchObject([
      { type: "heading", level: 2, text: "Section Title" },
      {
        type: "list",
        ordered: true,
        items: ["First", "[ ] Open task"],
        children: [
          [
            {
              type: "list",
              ordered: false,
              items: ["Sub A", "[x] Done task"],
              children: [[{ type: "list", ordered: false, items: ["Sub A1"] }], undefined],
            },
          ],
          undefined,
        ],
      },
    ]);

    expect(parseTaskListItem("[x] Shipped")).toEqual({ checked: true, text: "Shipped" });
    expect(parseTaskListItem("[X] Upper")).toEqual({ checked: true, text: "Upper" });
    expect(parseTaskListItem("[ ] Pending")).toEqual({ checked: false, text: "Pending" });
    expect(parseTaskListItem("[ ]")).toEqual({ checked: false, text: "" });
    expect(parseTaskListItem("Plain item")).toBeNull();

    // Extended inline syntax, snake_case preservation, Japanese emphasis, balanced parens, escapes, XSS
    expect(
      parseInlineMarkdown("これは**「重要」**で ~~旧仕様~~ と _note_ と __bold__ です"),
    ).toEqual([
      { type: "text", value: "これは" },
      { type: "strong", value: "「重要」" },
      { type: "text", value: "で " },
      { type: "del", value: "旧仕様" },
      { type: "text", value: " と " },
      { type: "em", value: "note" },
      { type: "text", value: " と " },
      { type: "strong", value: "bold" },
      { type: "text", value: " です" },
    ]);

    expect(
      parseInlineMarkdown("Keep snake_case_var, foo__bar__baz, and 2 * 3 * 4 literal"),
    ).toEqual([
      { type: "text", value: "Keep snake_case_var, foo__bar__baz, and 2 * 3 * 4 literal" },
    ]);

    expect(
      parseInlineMarkdown(
        "Escaped \\*star\\* and `` `ticks` `` and [wiki](https://en.wikipedia.org/wiki/Foo_(bar))",
      ),
    ).toEqual([
      { type: "text", value: "Escaped *star* and " },
      { type: "code", value: "`ticks`" },
      { type: "text", value: " and " },
      { type: "link", label: "wiki", href: "https://en.wikipedia.org/wiki/Foo_(bar)" },
    ]);

    expect(
      parseInlineMarkdown("Bad [**x**](JAVASCRIPT:alert(1)) and [d](data:text/html,hi)"),
    ).toEqual([
      { type: "text", value: "Bad [**x**](JAVASCRIPT:alert(1)) and [d](data:text/html,hi)" },
    ]);

    expect(parseInlineMarkdown("***both*** and **`cmd`**")).toEqual([
      { type: "strong", value: "*both*" },
      { type: "text", value: " and " },
      { type: "strong", value: "`cmd`" },
    ]);

    // Shiki language alias resolution
    expect(resolveShikiLang("ts")).toBe("typescript");
    expect(resolveShikiLang("TypeScript")).toBe("typescript");
    expect(resolveShikiLang("shell")).toBe("bash");
    expect(resolveShikiLang("yml")).toBe("yaml");
    expect(resolveShikiLang("py")).toBe("python");
    expect(resolveShikiLang("unknown-lang")).toBe("text");
    expect(resolveShikiLang("")).toBe("text");
  });

  it("renders tables, task lists, nested inline, blockquotes, copy button, and Shiki highlights without remounting", async () => {
    const highlightCalls: Array<{ lang: string; lines: readonly string[] }> = [];
    const mockHighlightClient: ShikiHighlightClient = {
      getCachedHighlight: () => undefined,
      highlightLines: async (lang, lines) => {
        highlightCalls.push({ lang, lines });
        return lines.map((line) => [{ content: line, color: "#79c0ff" }]);
      },
      dispose: () => {},
    };

    const initialTable = "| Item | Qty |\n| :--- | ---: |\n| **Apple** | 3 |\n";
    const harness = await mountMarkdownRendererInSolid(initialTable, true, mockHighlightClient);
    try {
      const tableBefore = collectElementsByTag(harness.root, "table")[0];
      const firstRowBefore = collectElementsByTag(harness.root, "tbody")[0]?.children[0];
      expect(tableBefore).toBeDefined();
      expect(collectElementsByTag(harness.root, "th").map((n) => n.props["data-align"])).toEqual([
        "left",
        "right",
      ]);
      const tableWrap = tableBefore?.parent;
      expect(tableWrap?.tag).toBe("figure");
      expect(tableWrap?.props["tabindex"]).toBe("0");
      expect(tableWrap?.props["aria-label"]).toBe("Table: Item, Qty");

      // Stream another table row -> reuses table & first row DOM nodes
      harness.setText(`${initialTable}| ~~Pear~~ | 1 |\n`);
      expect(collectElementsByTag(harness.root, "table")[0]).toBe(tableBefore);
      expect(collectElementsByTag(harness.root, "tbody")[0]?.children[0]).toBe(firstRowBefore);
      expect(collectElementsByTag(harness.root, "del").map(getTextContent)).toEqual(["Pear"]);

      // Nested inline, task lists, nested lists, and nested blockquote
      harness.setText(
        [
          "# Top",
          "",
          "> Quoted lead",
          "> - item with **`code`** and ***both***",
          "",
          "- [x] Done",
          "  - [ ] Nested",
        ].join("\n"),
      );
      expect(collectElementsByTag(harness.root, "h2").map(getTextContent)).toEqual(["Top"]);
      expect(collectElementsByTag(harness.root, "blockquote")).toHaveLength(1);
      expect(collectElementsByTag(harness.root, "input").map((n) => n.props["checked"])).toEqual([
        true,
        false,
      ]);
      const strongs = collectElementsByTag(harness.root, "strong");
      expect(strongs.some((s) => collectElementsByTag(s, "code").length === 1)).toBe(true);
      expect(strongs.some((s) => collectElementsByTag(s, "em").length === 1)).toBe(true);

      // Nested links never emit nested <a> elements (even across inline emphasis)
      harness.setText(
        "[[inner](https://x.example)](https://y.example) and [**[deep](https://x.example)**](https://z.example)",
      );
      const anchors = collectElementsByTag(harness.root, "a");
      expect(anchors.map((a) => a.props["href"])).toEqual([
        "https://y.example",
        "https://z.example",
      ]);
      expect(anchors.map(getTextContent)).toEqual(["inner", "deep"]);

      // Open streaming code block skips highlighting and hides copy button
      harness.setText("```ts\nconst x = 1;");
      harness.setStreaming(true);
      expect(highlightCalls).toHaveLength(0);
      expect(
        collectElementsByTag(harness.root, "button").filter(
          (b) => b.props["data-markdown-copy-code"] === "",
        ),
      ).toHaveLength(0);

      // Closed code block triggers Shiki highlighting and shows copy button
      harness.setText("```ts\nconst x = 1;\n```\n");
      harness.setStreaming(false);
      await Promise.resolve();
      await Promise.resolve();
      expect(highlightCalls).toEqual([{ lang: "typescript", lines: ["const x = 1;"] }]);
      const coloredSpans = collectElementsByTag(harness.root, "span").filter(
        (s) => (s.props["style"] as { color?: string } | undefined)?.color === "#79c0ff",
      );
      expect(coloredSpans.map(getTextContent)).toEqual(["const x = 1;"]);

      const copyBtn = collectElementsByTag(harness.root, "button").find(
        (b) => b.props["data-markdown-copy-code"] === "",
      );
      expect(copyBtn).toBeDefined();
      const copiedValues: string[] = [];
      const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          clipboard: {
            writeText: async (val: string) => {
              copiedValues.push(val);
            },
          },
        },
      });
      try {
        (copyBtn?.props["onClick"] as (() => void) | undefined)?.();
        await Promise.resolve();
        await Promise.resolve();
        expect(copiedValues).toEqual(["const x = 1;"]);
        expect(copyBtn?.props["data-copied"]).toBe("true");
      } finally {
        if (originalNavigator) {
          Object.defineProperty(globalThis, "navigator", originalNavigator);
        } else {
          Reflect.deleteProperty(globalThis, "navigator");
        }
      }
    } finally {
      harness.dispose();
    }
  });

  it("updates highlighted code block DOM when cached Shiki tokens switch directly from A to B", async () => {
    const cache = new Map<string, HighlightedLines>([
      ["typescript:const a = 1;", [[{ content: "const a = 1;", color: "#ff7b72" }]]],
      ["typescript:const b = 2;", [[{ content: "const b = 2;", color: "#7ee787" }]]],
    ]);
    const mockHighlightClient: ShikiHighlightClient = {
      getCachedHighlight: (lang, lines) => cache.get(`${lang}:${lines.join("\n")}`),
      highlightLines: async (lang, lines) =>
        cache.get(`${lang}:${lines.join("\n")}`) ??
        lines.map((line) => [{ content: line, color: "#79c0ff" }]),
      dispose: () => {},
    };

    const harness = await mountMarkdownRendererInSolid(
      "```ts\nconst a = 1;\n```",
      true,
      mockHighlightClient,
    );
    try {
      // Simulate `message.completed` finishing a streamed message whose closing fence had no
      // trailing newline (leaving the code block in the tail slot while streaming mode stays latched).
      harness.setStreaming(false);
      const codeEl = collectElementsByTag(harness.root, "code")[0];
      expect(codeEl).toBeDefined();
      if (!codeEl) throw new Error("Expected code element");
      expect(getTextContent(codeEl)).toBe("const a = 1;");
      expect(
        collectElementsByTag(codeEl, "span").map(
          (s) => (s.props["style"] as { color?: string } | undefined)?.color,
        ),
      ).toEqual(["#ff7b72"]);

      // Replace the tail code block with another already-cached snippet so highlightedTokens()
      // transitions directly from non-null array A to non-null array B without passing through null.
      harness.setText("```ts\nconst b = 2;\n```");
      expect(collectElementsByTag(harness.root, "code")[0]).toBe(codeEl);
      expect(getTextContent(codeEl)).toBe("const b = 2;");
      expect(
        collectElementsByTag(codeEl, "span").map(
          (s) => (s.props["style"] as { color?: string } | undefined)?.color,
        ),
      ).toEqual(["#7ee787"]);
    } finally {
      harness.dispose();
    }
  });

  it("renders closed fenced svg blocks via safe img data URL with Preview/Source toggle and labels audio/video fallbacks", async () => {
    const md = [
      "```svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="12"/></svg>',
      "```",
      "",
      "![stem](mix.flac) ![clip](demo.mp4) [master.aiff](file:///repo/master.aiff) [voice.opus](file:///repo/voice.opus)",
    ].join("\n");
    const harness = await mountMarkdownRendererInSolid(md, false);
    try {
      expect(collectElementsByTag(harness.root, "iframe")).toHaveLength(0);
      const imgs = collectElementsByTag(harness.root, "img");
      expect(imgs).toHaveLength(1);
      expect(String(imgs[0]?.props["src"] ?? "")).toMatch(/^data:image\/svg\+xml;base64,/);
      expect(imgs[0]?.props["referrerpolicy"]).toBe("no-referrer");

      const toggle = collectElementsByTag(harness.root, "button").find(
        (n) => n.props["data-svg-toggle"] !== undefined,
      );
      if (!toggle) throw new Error("Expected SVG toggle button");
      expect(getTextContent(toggle)).toBe("Source");
      (toggle.props["onClick"] as () => void)();
      expect(collectElementsByTag(harness.root, "img")).toHaveLength(0);
      expect(collectElementsByTag(harness.root, "pre")).toHaveLength(1);
      expect(getTextContent(toggle)).toBe("Preview");

      const fallbacks = collectElementsByTag(harness.root, "span")
        .filter((n) => n.props["data-markdown-image-fallback"] === "true")
        .map(getTextContent);
      expect(fallbacks).toEqual(["[Audio: stem]", "[Video: clip]"]);

      const audioIcons = collectElementsByTag(harness.root, "svg").filter(
        (n) => n.props["data-file-chip-kind"] === "audio",
      );
      expect(audioIcons).toHaveLength(2);
    } finally {
      harness.dispose();
    }
  });

  it("switches SharedFilePreview between rich Preview and Source modes based on line anchor and header toggle", async () => {
    const harness = await mountMarkdownRendererInSolid(
      "[notes.md](file:///repo/notes.md) [notes.md](file:///repo/notes.md#L2) [icon.svg](file:///repo/icon.svg)",
      false,
    );
    vi.stubGlobal("document", {
      documentElement: {},
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    try {
      const open = vi.fn().mockImplementation(async (action: { path: string }) => {
        if (action.path.endsWith(".svg")) {
          return {
            kind: "direct",
            file: {
              path: "/repo/icon.svg",
              relativePath: "icon.svg",
              text: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>',
              startLine: 1,
              totalLines: 1,
              truncated: false,
              modifiedAt: 1,
            },
          };
        }
        return {
          kind: "direct",
          file: {
            path: "/repo/notes.md",
            relativePath: "notes.md",
            text: "# Heading\nSecond line",
            startLine: 1,
            totalLines: 2,
            truncated: false,
            modifiedAt: 1,
          },
        };
      });
      harness.enablePreview("en", open);
      harness.ready();

      const findButton = (text: string) =>
        collectElementsByTag(harness.root, "button").find((n) => getTextContent(n) === text);

      // 1. No line anchor -> defaults to rich Markdown preview, can toggle to Source
      const mdBtn = findButton("notes.md");
      if (!mdBtn) throw new Error("missing notes.md button");
      (mdBtn.props["onClick"] as () => void)();
      await vi.waitFor(() =>
        expect(
          collectElementsByTag(harness.root, "div").some(
            (n) => n.props["data-file-preview-rich"] === "markdown",
          ),
        ).toBe(true),
      );
      expect(collectElementsByTag(harness.root, "h2").map(getTextContent)).toEqual(["Heading"]);
      const toggleToSource = collectElementsByTag(harness.root, "button").find(
        (n) => n.props["data-file-preview-mode-toggle"] !== undefined,
      );
      if (!toggleToSource) throw new Error("missing mode toggle");
      expect(getTextContent(toggleToSource)).toBe("Source");
      (toggleToSource.props["onClick"] as () => void)();
      expect(
        collectElementsByTag(harness.root, "div").some(
          (n) => n.props["data-file-preview-rich"] !== undefined,
        ),
      ).toBe(false);
      expect(getTextContent(toggleToSource)).toBe("Preview");
      const closeBtn = findButton("Close");
      if (!closeBtn) throw new Error("missing Close");
      (closeBtn.props["onClick"] as () => void)();

      // 2. With line anchor (#L2) -> defaults to Source with highlighted line
      const anchoredBtn = findButton("notes.md#L2");
      if (!anchoredBtn) throw new Error("missing notes.md#L2 button");
      (anchoredBtn.props["onClick"] as () => void)();
      await vi.waitFor(() =>
        expect(
          collectElementsByTag(harness.root, "span").some(
            (n) => n.props["data-highlighted-line"] === "true",
          ),
        ).toBe(true),
      );
      expect(
        collectElementsByTag(harness.root, "div").some(
          (n) => n.props["data-file-preview-rich"] !== undefined,
        ),
      ).toBe(false);
      const closeBtn2 = findButton("Close");
      if (!closeBtn2) throw new Error("missing Close");
      (closeBtn2.props["onClick"] as () => void)();

      // 3. .svg without line anchor -> renders safe <img src="data:image/svg+xml;base64,...">
      const svgBtn = findButton("icon.svg");
      if (!svgBtn) throw new Error("missing icon.svg button");
      (svgBtn.props["onClick"] as () => void)();
      await vi.waitFor(() => expect(collectElementsByTag(harness.root, "img")).toHaveLength(1));
      expect(collectElementsByTag(harness.root, "iframe")).toHaveLength(0);
      expect(String(collectElementsByTag(harness.root, "img")[0]?.props["src"] ?? "")).toMatch(
        /^data:image\/svg\+xml;base64,/,
      );
      expect(collectElementsByTag(harness.root, "img")[0]?.props["referrerpolicy"]).toBe(
        "no-referrer",
      );
    } finally {
      harness.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("blocks SVG image preview in both Markdown fences and SharedFilePreview when rendererSandboxed is false", async () => {
    vi.stubGlobal("document", {
      documentElement: {},
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("window", {
      anyprojectsDesktop: { rendererSandboxed: false },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    const md = [
      "```svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>',
      "```",
      "",
      "[icon.svg](file:///repo/icon.svg)",
    ].join("\n");
    const harness = await mountMarkdownRendererInSolid(md, false);
    try {
      // Fenced ```svg must stay source-only with zero <img> and no toggle
      expect(collectElementsByTag(harness.root, "img")).toHaveLength(0);
      expect(
        collectElementsByTag(harness.root, "button").filter(
          (n) => n.props["data-svg-toggle"] !== undefined,
        ),
      ).toHaveLength(0);
      expect(collectElementsByTag(harness.root, "pre")).toHaveLength(1);

      // SharedFilePreview .svg must also stay source-only with zero <img> and no mode toggle
      const open = vi.fn().mockResolvedValue({
        kind: "direct",
        file: {
          path: "/repo/icon.svg",
          relativePath: "icon.svg",
          text: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>',
          startLine: 1,
          totalLines: 1,
          truncated: false,
          modifiedAt: 1,
        },
      });
      harness.enablePreview("en", open);
      harness.ready();
      const svgBtn = collectElementsByTag(harness.root, "button").find(
        (n) => getTextContent(n) === "icon.svg",
      );
      if (!svgBtn) throw new Error("missing icon.svg button");
      (svgBtn.props["onClick"] as () => void)();
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      expect(collectElementsByTag(harness.root, "img")).toHaveLength(0);
      expect(
        collectElementsByTag(harness.root, "button").filter(
          (n) => n.props["data-file-preview-mode-toggle"] !== undefined,
        ),
      ).toHaveLength(0);
      expect(getTextContent(harness.root)).toContain("<rect width=");
    } finally {
      harness.dispose();
      vi.unstubAllGlobals();
    }
  });
});
