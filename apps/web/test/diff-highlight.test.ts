import { describe, expect, it } from "vitest";
import {
  applyBoundedRecordUpdate,
  MAX_CACHED_COMMAND_CATALOG_KEYS,
  touchLruKeyOrder,
} from "../src/components/ChatTimeline.js";
import { MAX_LOCAL_PR_DRAFTS, upsertBoundedPrDraft } from "../src/components/DiffViewer.js";
import {
  createPlainTokens,
  detectShikiLang,
  parseUnifiedPatch,
  resolvePatchTarget,
  type ShikiWorkerRequest,
  type ShikiWorkerResponse,
} from "../src/diff-parser.js";
import {
  createShikiHighlightClient,
  DEFAULT_IDLE_WORKER_TIMEOUT_MS,
  DEFAULT_MAX_CACHE_CHARS,
  DEFAULT_MAX_CACHE_ENTRIES,
  MOBILE_IDLE_WORKER_TIMEOUT_MS,
  MOBILE_MAX_CACHE_CHARS,
  MOBILE_MAX_CACHE_ENTRIES,
  type ShikiWorkerLike,
} from "../src/shiki-client.js";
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
  it.each(["", " "])("空のコンテキスト行 %j の後もハンクと両側の行番号を維持する", (blank) => {
    const lines = parseUnifiedPatch(
      ["@@ -10,4 +20,4 @@", " first", blank, "-removed", "+added", " last", ""].join("\n"),
    );
    expect(lines.slice(2)).toMatchObject([
      { kind: "context", code: "", oldLineNumber: 11, newLineNumber: 21 },
      { kind: "del", code: "removed", oldLineNumber: 12, newLineNumber: null },
      { kind: "add", code: "added", oldLineNumber: null, newLineNumber: 22 },
      { kind: "context", code: "last", oldLineNumber: 13, newLineNumber: 23 },
    ]);
    expect(resolvePatchTarget(lines, { hunk: 1, side: "old", line: 12 })).toEqual({
      index: 3,
      kind: "old",
    });
    expect(resolvePatchTarget(lines, { hunk: 1, side: "new", line: 22 })).toEqual({
      index: 4,
      kind: "new",
    });
  });

  it("切り詰め直前の空行も末尾改行の後もソース行として数えない", () => {
    const prefix = "@@ -1,4 +1,4 @@\n real\n";
    const lines = parseUnifiedPatch(`${prefix}\n... (diff truncated)\n`);
    const meta = { kind: "meta", oldLineNumber: null, newLineNumber: null };
    expect(lines.slice(2)).toMatchObject([
      { ...meta, raw: "" },
      { ...meta, raw: "... (diff truncated)" },
    ]);
    const trailing = parseUnifiedPatch(prefix);
    expect(trailing).toHaveLength(2);
    for (const side of ["old", "new"] as const) {
      expect(resolvePatchTarget(lines, { side, line: 2 })).toBeNull();
      expect(resolvePatchTarget(trailing, { side, line: 2 })).toBeNull();
    }
  });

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

    // Deleting `-- ` comments (`--- `) and adding `++ ` lines (`+++ `) inside hunks keep exact
    // kinds and line numbers, while post-hunk file headers (`--- a/...`, `+++ b/...`) stay meta.
    const sqlPatch = [
      "--- a/query.sql",
      "+++ b/query.sql",
      "@@ -1,3 +1,3 @@",
      " SELECT 1;",
      "--- old comment",
      "+++ new expr",
      " SELECT 2;",
      "--- a/next.sql",
      "+++ b/next.sql",
      "@@ -1,1 +1,1 @@",
      "-SELECT 3;",
      "+SELECT 4;",
    ].join("\n");
    const parsedSql = parseUnifiedPatch(sqlPatch);
    expect(parsedSql.map((l) => l.kind)).toEqual([
      "meta",
      "meta",
      "hunk",
      "context",
      "del",
      "add",
      "context",
      "meta",
      "meta",
      "hunk",
      "del",
      "add",
    ]);
    expect(parsedSql[4]).toMatchObject({
      kind: "del",
      code: "-- old comment",
      oldLineNumber: 2,
      newLineNumber: null,
    });
    expect(parsedSql[5]).toMatchObject({
      kind: "add",
      code: "++ new expr",
      oldLineNumber: null,
      newLineNumber: 2,
    });
    expect(parsedSql[6]).toMatchObject({
      kind: "context",
      code: "SELECT 2;",
      oldLineNumber: 3,
      newLineNumber: 3,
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

  it("deduplicates concurrent identical requests, supports synchronous cache lookup, and bounds cache with LRU eviction", async () => {
    const mockWorker = new MockShikiWorker();
    const client = createShikiHighlightClient(() => mockWorker);

    const sharedLines = ["export const speed = 100;"];
    expect(client.getCachedHighlight?.("typescript", sharedLines)).toBeUndefined();

    // 3 concurrent identical requests must dispatch only 1 worker postMessage
    const p1 = client.highlightLines("typescript", sharedLines);
    const p2 = client.highlightLines("typescript", sharedLines);
    const p3 = client.highlightLines("typescript", sharedLines);
    expect(mockWorker.requests).toHaveLength(1);

    const req = mockWorker.requests[0];
    if (!req) throw new Error("Expected worker request");
    mockWorker.respond({
      id: req.id,
      tokens: [[{ content: "export const speed = 100;", color: "#79c0ff" }]],
    });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(r2);
    expect(r2).toEqual(r3);
    expect(client.getCachedHighlight?.("typescript", sharedLines)).toEqual(r1);

    // Desktop & mobile cache defaults stay tightened for memory hygiene
    expect(DEFAULT_MAX_CACHE_ENTRIES).toBe(80);
    expect(DEFAULT_MAX_CACHE_CHARS).toBe(800_000);
    expect(DEFAULT_IDLE_WORKER_TIMEOUT_MS).toBe(20_000);
    expect(MOBILE_MAX_CACHE_ENTRIES).toBe(40);
    expect(MOBILE_MAX_CACHE_CHARS).toBe(300_000);
    expect(MOBILE_IDLE_WORKER_TIMEOUT_MS).toBe(15_000);

    // Populate beyond desktop cache capacity (80) while refreshing sharedLines via LRU touch
    const totalEntries = DEFAULT_MAX_CACHE_ENTRIES + 5;
    for (let i = 0; i < totalEntries; i += 1) {
      if (i === 50) {
        // Touch sharedLines before capacity is reached so it moves to MRU and survives eviction
        expect(client.getCachedHighlight?.("typescript", sharedLines)).toEqual(r1);
      }
      const l = [`const item_${i} = ${i};`];
      const p = client.highlightLines("typescript", l);
      const latest = mockWorker.requests.at(-1);
      if (!latest) throw new Error("Expected worker request");
      mockWorker.respond({
        id: latest.id,
        tokens: [[{ content: l[0] ?? "", color: "#e6edf3" }]],
      });
      await p;
    }

    // Oldest untouched entries (item_0..item_4) were evicted; refreshed sharedLines and newest remain cached
    expect(client.getCachedHighlight?.("typescript", ["const item_0 = 0;"])).toBeUndefined();
    expect(client.getCachedHighlight?.("typescript", ["const item_4 = 4;"])).toBeUndefined();
    expect(client.getCachedHighlight?.("typescript", sharedLines)).toEqual(r1);
    expect(
      client.getCachedHighlight?.("typescript", [
        `const item_${totalEntries - 1} = ${totalEntries - 1};`,
      ]),
    ).toBeDefined();

    client.dispose();
  });

  it("enforces default 800_000-char cache budget by skipping oversized entries and evicting oldest", async () => {
    const mockWorker = new MockShikiWorker();
    const client = createShikiHighlightClient(() => mockWorker);

    const chunk300k = ["a".repeat(300_000)];
    const chunk300kB = ["b".repeat(300_000)];
    const chunk300kC = ["c".repeat(300_000)];
    const oversized = ["x".repeat(DEFAULT_MAX_CACHE_CHARS + 10)];

    for (const lines of [chunk300k, chunk300kB, chunk300kC, oversized]) {
      const p = client.highlightLines("typescript", lines);
      const latest = mockWorker.requests.at(-1);
      if (!latest) throw new Error("Expected worker request");
      mockWorker.respond({
        id: latest.id,
        tokens: [[{ content: lines[0] ?? "", color: "#e6edf3" }]],
      });
      await p;
    }

    // chunk300k + chunk300kB + chunk300kC = 900k > 800k, so chunk300k was evicted; oversized is never cached
    expect(client.getCachedHighlight?.("typescript", chunk300k)).toBeUndefined();
    expect(client.getCachedHighlight?.("typescript", chunk300kB)).toBeDefined();
    expect(client.getCachedHighlight?.("typescript", chunk300kC)).toBeDefined();
    expect(client.getCachedHighlight?.("typescript", oversized)).toBeUndefined();

    client.dispose();
  });

  it("caps ChatTimeline command catalog keys and DiffViewer local PR drafts with LRU max 16", () => {
    expect(MAX_CACHED_COMMAND_CATALOG_KEYS).toBe(16);
    expect(MAX_LOCAL_PR_DRAFTS).toBe(16);

    const order = new Set<string>();
    let catalogs: Record<string, readonly string[]> = {};
    let epochs: Record<string, number> = {};
    for (let i = 0; i < MAX_CACHED_COMMAND_CATALOG_KEYS + 4; i += 1) {
      const key = `proj:th-${i}:codex`;
      if (i === MAX_CACHED_COMMAND_CATALOG_KEYS) {
        // Touch th-0 as MRU before inserting beyond capacity
        order.delete("proj:th-0:codex");
        order.add("proj:th-0:codex");
      }
      const evicted = touchLruKeyOrder(order, key, MAX_CACHED_COMMAND_CATALOG_KEYS);
      catalogs = applyBoundedRecordUpdate<readonly string[]>(catalogs, key, [`cmd-${i}`], evicted);
      epochs = applyBoundedRecordUpdate(epochs, key, i, evicted);
    }
    expect(Object.keys(catalogs)).toHaveLength(MAX_CACHED_COMMAND_CATALOG_KEYS);
    expect(Object.keys(epochs)).toHaveLength(MAX_CACHED_COMMAND_CATALOG_KEYS);
    expect(catalogs["proj:th-0:codex"]).toEqual(["cmd-0"]);
    expect(epochs["proj:th-0:codex"]).toBe(0);
    expect(catalogs["proj:th-1:codex"]).toBeUndefined();
    expect(epochs["proj:th-1:codex"]).toBeUndefined();
    expect(catalogs["proj:th-4:codex"]).toBeUndefined();
    expect(catalogs[`proj:th-${MAX_CACHED_COMMAND_CATALOG_KEYS + 3}:codex`]).toEqual([
      `cmd-${MAX_CACHED_COMMAND_CATALOG_KEYS + 3}`,
    ]);

    let drafts: Record<
      string,
      { title: string; body: string; baseBranch: string; draft: boolean }
    > = {};
    for (let i = 0; i < MAX_LOCAL_PR_DRAFTS + 3; i += 1) {
      if (i === MAX_LOCAL_PR_DRAFTS) {
        // Re-edit key-0 to promote it to MRU before capacity overflows
        drafts = upsertBoundedPrDraft(drafts, "proj:t-0", {
          title: "Updated 0",
          body: "",
          baseBranch: "main",
          draft: false,
        });
      }
      drafts = upsertBoundedPrDraft(drafts, `proj:t-${i}`, {
        title: `Title ${i}`,
        body: "",
        baseBranch: "main",
        draft: false,
      });
    }
    expect(Object.keys(drafts)).toHaveLength(MAX_LOCAL_PR_DRAFTS);
    expect(drafts["proj:t-0"]?.title).toBe("Updated 0");
    expect(drafts["proj:t-1"]).toBeUndefined();
    expect(drafts["proj:t-3"]).toBeUndefined();
    expect(drafts[`proj:t-${MAX_LOCAL_PR_DRAFTS + 2}`]?.title).toBe(
      `Title ${MAX_LOCAL_PR_DRAFTS + 2}`,
    );
    // Clearing an entry deletes it without adding new keys
    drafts = upsertBoundedPrDraft(drafts, "proj:t-0", null);
    expect(drafts["proj:t-0"]).toBeUndefined();
    expect(Object.keys(drafts)).toHaveLength(MAX_LOCAL_PR_DRAFTS - 1);
  });

  it("releases idle worker without dropping cache and lazily restarts on next cache miss", async () => {
    const created: MockShikiWorker[] = [];
    const client = createShikiHighlightClient(() => {
      const w = new MockShikiWorker();
      created.push(w);
      return w;
    });

    const linesA = ["const first = 1;"];
    const p1 = client.highlightLines("typescript", linesA);
    expect(created).toHaveLength(1);
    const w1 = created[0];
    if (!w1) throw new Error("Expected first worker");

    // Releasing while a request is still in flight must NOT terminate the worker.
    client.releaseIdleWorker?.();
    expect(w1.terminated).toBe(false);

    w1.respond({
      id: w1.requests[0]?.id ?? 1,
      tokens: [[{ content: "const first = 1;", color: "#79c0ff" }]],
    });
    const resA = await p1;

    // Once idle, releaseIdleWorker terminates the worker while keeping cached tokens intact.
    client.releaseIdleWorker?.();
    expect(w1.terminated).toBe(true);
    expect(client.getCachedHighlight?.("typescript", linesA)).toEqual(resA);

    // Cache hit does not respawn the worker.
    expect(await client.highlightLines("typescript", linesA)).toEqual(resA);
    expect(created).toHaveLength(1);

    // Cache miss lazily spawns a fresh worker.
    const linesB = ["const second = 2;"];
    const p2 = client.highlightLines("typescript", linesB);
    expect(created).toHaveLength(2);
    const w2 = created[1];
    if (!w2) throw new Error("Expected second worker");
    w2.respond({
      id: w2.requests[0]?.id ?? 2,
      tokens: [[{ content: "const second = 2;", color: "#ff7b72" }]],
    });
    expect(await p2).toEqual([[{ content: "const second = 2;", color: "#ff7b72" }]]);

    client.dispose();
    expect(w2.terminated).toBe(true);
  });

  it("respects custom cache limits, clearCache, and idle worker auto-termination", async () => {
    const workers: MockShikiWorker[] = [];
    const client = createShikiHighlightClient(
      () => {
        const w = new MockShikiWorker();
        workers.push(w);
        return w;
      },
      { maxCacheEntries: 2, maxCacheChars: 1000, idleWorkerTimeoutMs: 25 },
    );

    for (let i = 0; i < 3; i += 1) {
      const line = `const k${i} = ${i};`;
      const pending = client.highlightLines("typescript", [line]);
      const active = workers.at(-1);
      const req = active?.requests.at(-1);
      if (!active || !req) throw new Error("Expected worker request");
      active.respond({ id: req.id, tokens: [[{ content: line, color: "#79c0ff" }]] });
      await pending;
    }

    expect(client.getCachedHighlight?.("typescript", ["const k0 = 0;"])).toBeUndefined();
    expect(client.getCachedHighlight?.("typescript", ["const k2 = 2;"])).toBeDefined();

    // Idle timer automatically terminates the background worker without clearing cache
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(workers[0]?.terminated).toBe(true);
    expect(client.getCachedHighlight?.("typescript", ["const k2 = 2;"])).toBeDefined();

    client.clearCache?.();
    expect(client.getCachedHighlight?.("typescript", ["const k2 = 2;"])).toBeUndefined();

    client.dispose();
  });
});
