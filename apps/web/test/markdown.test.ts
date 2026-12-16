import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import solidPlugin from "vite-plugin-solid";
import { describe, expect, it } from "vitest";
import {
  getAllMarkdownBlocks,
  parseInlineMarkdown,
  parseMarkdownIncremental,
} from "../src/markdown.js";

interface TestTreeNode {
  readonly kind: "element" | "text";
  readonly tag?: string;
  text: string;
  readonly children: TestTreeNode[];
  parent: TestTreeNode | null;
}

interface MarkdownTestHarness {
  readonly root: TestTreeNode;
  readonly setText: (next: string) => void;
  readonly setStreaming: (next: boolean) => void;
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
): Promise<MarkdownTestHarness> {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const webRoot = resolve(testDir, "..");
  const rendererPath = resolve(webRoot, "src/components/MarkdownRenderer.tsx");
  const universalModuleId = "virtual:test-universal-renderer";
  const resolvedUniversalId = "\0test-universal-renderer";
  const entryModuleId = "virtual:test-markdown-entry";
  const resolvedEntryId = "\0test-markdown-entry";

  const universalRendererSource = `
    import { createRenderer } from "solid-js/universal";
    const renderer = createRenderer({
      createElement(tag) {
        return { kind: "element", tag, text: "", children: [], parent: null };
      },
      createTextNode(value) {
        return { kind: "text", text: String(value), children: [], parent: null };
      },
      replaceText(node, value) {
        node.text = String(value);
      },
      setProperty() {},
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

    export function mount(initialText, initialStreaming) {
      let dispose = () => {};
      const root = createElement("div");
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
          }),
        );
      });
      return { root, setText, setStreaming, dispose };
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
          if (id === entryModuleId || id.endsWith(entryModuleId)) return resolvedEntryId;
          if (id === universalModuleId || id.endsWith(universalModuleId)) {
            return resolvedUniversalId;
          }
          return null;
        },
        load(id) {
          if (id === resolvedUniversalId) return universalRendererSource;
          if (id === resolvedEntryId) return entrySource;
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
    readonly mount: (text: string, streaming: boolean) => MarkdownTestHarness;
  };
  return mod.mount(initialText, initialStreaming);
}

describe("Incremental Zero-Layout-Shift Markdown Parser", () => {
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
});
