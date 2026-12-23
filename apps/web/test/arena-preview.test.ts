import type { ToolCallItem } from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import {
  isLocalPreviewConnection,
  isPreviewResult,
  localAppUrl,
  previewGeometry,
  previewUnavailableMessage,
  recordedChecks,
  scrollRatio,
} from "../src/arena-preview.js";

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
