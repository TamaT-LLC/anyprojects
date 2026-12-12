import { describe, expect, it } from "vitest";
import {
  createPlainTokens,
  detectShikiLang,
  parseUnifiedPatch,
  type ShikiWorkerRequest,
  type ShikiWorkerResponse,
} from "../src/diff-parser.js";
import { createShikiHighlightClient, type ShikiWorkerLike } from "../src/shiki-client.js";
import { highlightLinesWithShiki } from "../src/workers/shiki-worker.js";

class MockShikiWorker implements ShikiWorkerLike {
  onmessage: ((ev: MessageEvent<ShikiWorkerResponse>) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  readonly requests: ShikiWorkerRequest[] = [];
  terminated = false;

  postMessage(message: ShikiWorkerRequest): void {
    this.requests.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  respond(res: ShikiWorkerResponse): void {
    this.onmessage?.({ data: res } as MessageEvent<ShikiWorkerResponse>);
  }

  triggerError(): void {
    this.onerror?.({} as Event);
  }
}

describe("Diff parser & Shiki Web Worker highlighting", () => {
  it("parses unified diffs with accurate old/new line numbers and stripped code", () => {
    const patch = [
      "diff --git a/src/auth.ts b/src/auth.ts",
      "index 1234567..89abcdef 100644",
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -10,4 +10,5 @@ export function verifyToken(token: string) {",
      " const trimmed = token.trim();",
      "-if (!trimmed) return false;",
      "+if (trimmed.length === 0) {",
      "+  return false;",
      "+}",
      " return trimmed.startsWith('ap_');",
      "",
    ].join("\n");

    const parsed = parseUnifiedPatch(patch);
    expect(parsed.map((l) => l.kind)).toEqual([
      "meta",
      "meta",
      "meta",
      "meta",
      "hunk",
      "context",
      "del",
      "add",
      "add",
      "add",
      "context",
    ]);

    expect(parsed[5]).toMatchObject({
      kind: "context",
      code: "const trimmed = token.trim();",
      oldLineNumber: 10,
      newLineNumber: 10,
    });
    expect(parsed[6]).toMatchObject({
      kind: "del",
      code: "if (!trimmed) return false;",
      oldLineNumber: 11,
      newLineNumber: null,
    });
    expect(parsed[7]).toMatchObject({
      kind: "add",
      code: "if (trimmed.length === 0) {",
      oldLineNumber: null,
      newLineNumber: 11,
    });
    expect(parsed[9]).toMatchObject({
      kind: "add",
      code: "}",
      oldLineNumber: null,
      newLineNumber: 13,
    });
    expect(parsed[10]).toMatchObject({
      kind: "context",
      code: "return trimmed.startsWith('ap_');",
      oldLineNumber: 12,
      newLineNumber: 14,
    });
  });

  it("detects supported Shiki languages from file paths and falls back to text", () => {
    expect(detectShikiLang("apps/web/src/App.tsx")).toBe("tsx");
    expect(detectShikiLang("packages/contracts/src/domain.ts")).toBe("typescript");
    expect(detectShikiLang("verification/bombadil/harness-server.mjs")).toBe("javascript");
    expect(detectShikiLang("README.md")).toBe("markdown");
    expect(detectShikiLang("Cargo.toml")).toBe("toml");
    expect(detectShikiLang("Dockerfile")).toBe("bash");
    expect(detectShikiLang("LICENSE")).toBe("text");
    expect(detectShikiLang("assets/image.unknown")).toBe("text");
  });

  it("falls back cleanly to plain monospace tokens when Worker is unavailable", async () => {
    const client = createShikiHighlightClient(() => null);
    const lines = ["const x = 1;", "", "export default x;"];
    const tokens = await client.highlightLines("typescript", lines);

    expect(tokens).toEqual(createPlainTokens(lines));
    expect(tokens).toHaveLength(3);
    expect(tokens[1]).toEqual([]);
    client.dispose();
  });

  it("dispatches to Web Worker, caches results, and degrades gracefully on worker error", async () => {
    const mockWorker = new MockShikiWorker();
    const client = createShikiHighlightClient(() => mockWorker);

    const lines = ["const answer = 42;"];
    const p1 = client.highlightLines("typescript", lines);
    expect(mockWorker.requests).toHaveLength(1);
    const req1 = mockWorker.requests[0];
    expect(req1?.lang).toBe("typescript");

    mockWorker.respond({
      id: req1?.id ?? 1,
      tokens: [
        [
          { content: "const", color: "#ff7b72" },
          { content: " answer = ", color: "#e6edf3" },
          { content: "42;", color: "#79c0ff" },
        ],
      ],
    });

    const res1 = await p1;
    expect(res1[0]?.[0]).toEqual({ content: "const", color: "#ff7b72" });

    // Second call with identical lang + lines hits cache without posting to worker
    const res2 = await client.highlightLines("typescript", lines);
    expect(res2).toEqual(res1);
    expect(mockWorker.requests).toHaveLength(1);

    // Worker error resolves in-flight request with plain fallback tokens
    const p3 = client.highlightLines("typescript", ["let broken = true;"]);
    expect(mockWorker.requests).toHaveLength(2);
    mockWorker.triggerError();
    const res3 = await p3;
    expect(res3).toEqual([[{ content: "let broken = true;" }]]);
    expect(mockWorker.terminated).toBe(true);

    client.dispose();
  });

  it("highlights TypeScript code with Shiki JS regex engine preserving exact line count", async () => {
    const lines = [
      'export const engine = "grok";',
      "",
      "export function greet(name: string): string {",
      '  return "Hello " + name;',
      "}",
    ];
    const tokens = await highlightLinesWithShiki("typescript", lines);
    expect(tokens).toHaveLength(lines.length);
    expect(
      tokens[0]?.some((tok) => typeof tok.color === "string" && tok.color.startsWith("#")),
    ).toBe(true);
    expect(tokens[0]?.map((t) => t.content).join("")).toBe(lines[0]);
    expect(tokens[1]).toEqual([]);
  });
});
