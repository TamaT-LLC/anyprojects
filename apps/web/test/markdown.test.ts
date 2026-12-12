import { describe, expect, it } from "vitest";
import {
  getAllMarkdownBlocks,
  parseInlineMarkdown,
  parseMarkdownIncremental,
} from "../src/markdown.js";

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
});
