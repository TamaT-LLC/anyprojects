import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArenaPreviewSession, buildInlineArenaPreviews } from "../src/ws/arena-preview.js";

function fetchAsset(url: string, path = "/", method = "GET", wrongHost = false) {
  const { port, host } = new URL(url);
  return new Promise<{ code: number | undefined; body: string; policy?: string | undefined }>(
    (resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          agent: false,
          port,
          path,
          method,
          headers: { host: wrongHost ? "localhost" : host },
        },
        (res) => {
          const raw: Buffer[] = [];
          res.on("data", (chunk: Buffer) => raw.push(chunk));
          res.on("end", () =>
            resolve({
              code: res.statusCode,
              body: Buffer.concat(raw).toString(),
              policy: String(res.headers["content-security-policy"]),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    },
  );
}

describe("local Arena artifacts", () => {
  let temp: string;
  let a: string;
  let b: string;
  let session: ArenaPreviewSession;

  function write(path: string, body: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "ap-preview-"));
    a = join(temp, "project", "a");
    b = join(temp, "project", "b");
    for (const dir of [a, b]) mkdirSync(dir, { recursive: true });
    session = new ArenaPreviewSession("request", "arena", [
      { threadId: "a", worktreePath: a },
      { threadId: "b", worktreePath: b },
    ]);
  });

  afterEach(() => {
    session.close();
    rmSync(temp, { force: true, recursive: true });
  });

  it("inlines verified assets, neutralizes closing tags and isolates remote previews", async () => {
    write(
      join(a, "preview.html"),
      '<!doctype html><base href="https://invalid/"><link href="./style.css" rel="stylesheet"><script type="module" src="app.js"></script><img src="a.png"><script src="../secret.js"></script><script src="main.js"></script>',
    );
    write(join(a, "style.css"), "body{color:red}/* </style> */");
    write(join(a, "app.js"), 'window.test="</script>"');
    write(join(a, "a.png"), "png");
    write(join(a, "../secret.js"), "SECRET");
    symlinkSync(join(a, "../secret.js"), join(a, "main.js"));
    write(join(b, "preview.png"), "png");
    const [site, image] = await buildInlineArenaPreviews(session.candidates);
    if (site?.kind !== "site") throw new Error("missing site");
    for (const part of [
      "<!doctype html><meta",
      "connect-src 'none'",
      "anyprojects.preview.",
      "<style>body",
      "<\\/style>",
      '<script type="module">window.test=',
      "<\\/script>",
      "data:image/png;base64,cG5n",
    ])
      expect(site.srcdoc).toContain(part);
    expect(site.srcdoc).not.toMatch(/<base|SECRET/);
    expect(image).toMatchObject({ kind: "image", dataUrl: "data:image/png;base64,cG5n" });
  });
  it("replaces whole scripts and preserves dollar sequences and subsequent scripts", async () => {
    write(
      join(a, "preview.html"),
      '<script src="app.js" type="module">fallback()</script><script src="main.js" /><script src="script.js">ignored()</script><script>keep()</script>',
    );
    write(join(a, "app.js"), 'const text="$& $1 $$";');
    write(join(a, "main.js"), "second()");
    write(join(a, "script.js"), "third()");
    const [site] = await buildInlineArenaPreviews(session.candidates);
    if (site?.kind !== "site") throw new Error("missing site");
    expect(site.srcdoc).toContain(
      '<script type="module">const text="$& $1 $$";</script><script>second()</script><script>third()</script><script>keep()</script>',
    );
  });

  it("rejects oversized inline assets and images without limiting local serving", async () => {
    write(join(a, "preview.html"), '<script src="app.js"></script>');
    for (const file of [join(a, "app.js"), join(b, "preview.png")]) {
      write(file, "x");
      truncateSync(file, 2 * 1024 * 1024 + 1);
    }
    const large = { kind: "unavailable", reason: "too-large" };
    expect(await buildInlineArenaPreviews(session.candidates)).toMatchObject([large, large]);
    expect(await session.start()).toMatchObject([{ kind: "site" }, { kind: "image" }]);
  });

  it("bounds concurrent inline builds and releases capacity after completion", async () => {
    write(join(a, "preview.html"), "<p>Hello</p>");
    const candidates = session.candidates.slice(0, 1);
    const builds = Array.from({ length: 12 }, () => buildInlineArenaPreviews(candidates));
    expect(await buildInlineArenaPreviews(candidates)).toEqual([
      { threadId: "a", kind: "unavailable", reason: "unreadable" },
    ]);
    for (const result of await Promise.all(builds)) expect(result[0]?.kind).toBe("site");
    expect((await buildInlineArenaPreviews(candidates))[0]?.kind).toBe("site");
  });

  it("limits encoded candidates and the whole comparison", async () => {
    write(join(a, "preview.html"), "x".repeat(2 * 1024 * 1024 + 1));
    write(join(b, "preview.png"), "x".repeat(1600000));
    const large = { kind: "unavailable", reason: "too-large" };
    expect(await buildInlineArenaPreviews(session.candidates)).toMatchObject([large, large]);
    write(join(a, "preview.html"), "x".repeat(1700000));
    const results = await buildInlineArenaPreviews(
      Array.from({ length: 4 }, (_, i) => ({ threadId: String(i), worktreePath: a })),
    );
    expect(results.map((r) => r.kind)).toEqual(["site", "site", "site", "unavailable"]);
    expect(results[3]).toMatchObject(large);
  });
  it("serves isolated builds with absolute asset paths, a constrained bridge and revocable host tokens", async () => {
    write(
      join(a, "dist/index.html"),
      '<!doctype html><b>First</b><script type="module" src="/assets/a.js"></script>',
    );
    write(join(a, "dist/assets/a.js"), "document.body.dataset.active = 'true'");
    write(join(b, "apps/web/dist/index.html"), "<b>Second</b>");
    const [first, second] = await session.start();
    if (first?.kind !== "site" || second?.kind !== "site") throw new Error("Missing sites");
    expect(first.url).not.toBe(second.url);
    expect(first.url).toMatch(/^http:\/\/[0-9a-f]{32}\.localhost:\d+\/$/);
    const index = await fetchAsset(first.url);
    expect(index).toMatchObject({ code: 200, body: expect.stringContaining("First") });
    expect(index.body).toContain("anyprojects.preview.");
    expect(index.policy).toContain("sandbox allow-scripts");
    expect(index.policy).not.toContain("allow-same-origin");
    expect(index.policy).toContain("default-src 'none'");
    expect(await fetchAsset(first.url, "/assets/a.js?v=1")).toMatchObject({
      code: 200,
      body: expect.stringContaining("active"),
    });
    expect(await fetchAsset(second.url, "/assets/a.js")).toMatchObject({ code: 404 });
    expect(await fetchAsset(second.url, "/")).toMatchObject({
      body: expect.stringContaining("Second"),
    });
    expect(await fetchAsset(first.url, "/", "HEAD")).toMatchObject({ code: 200, body: "" });
    expect(await fetchAsset(first.url, "/", "POST")).toMatchObject({ code: 405 });
    expect(await fetchAsset(first.url, "/", "GET", true)).toMatchObject({ code: 404 });
    session.close();
    await expect(fetchAsset(first.url)).rejects.toThrow();
  });

  it("does not serve repository source, dotfiles, links, traversal or oversized artifacts", async () => {
    write(join(a, "preview.html"), "<b>Preview</b>");
    write(join(a, "src/secret.js"), "private");
    write(join(a, "package.json"), "private");
    write(join(a, "assets/.hidden.js"), "private");
    write(join(a, "assets/node_modules/vendor.js"), "private");
    write(join(a, "assets/map.js.map"), "private");
    write(join(b, "other.js"), "private");
    write(join(a, "assets/large.js"), "private");
    truncateSync(join(a, "assets/large.js"), 13 * 1024 * 1024);
    linkSync(join(b, "other.js"), join(a, "assets/hardlink.js"));
    symlinkSync(join(b, "other.js"), join(a, "assets/link.js"));
    symlinkSync(b, join(a, "assets/external"));
    const [first] = await session.start();
    if (first?.kind !== "site") throw new Error("Missing site");
    for (const path of [
      "/src/secret.js",
      "/package.json",
      "/assets/.hidden.js",
      "/assets/node_modules/vendor.js",
      "/assets/link.js",
      "/assets/hardlink.js",
      "/assets/external/other.js",
      "/assets/map.js.map",
      "/assets/large.js",
      "/assets/../src/secret.js",
      "/assets/%2e%2e/src/secret.js",
      "/assets/%5c..%5csrc/secret.js",
      "/assets/%00.js",
      "/assets/%",
      "//assets/link.js",
    ]) {
      expect(await fetchAsset(first.url, path), path).toMatchObject({
        code: 404,
        body: "Preview unavailable",
      });
    }
  });

  it("distinguishes missing artifacts, unbuilt app entry points and a static image", async () => {
    write(join(a, "index.html"), '<script type="module" src="/src/main.tsx"></script>');
    expect(await session.start()).toEqual([
      { threadId: "a", kind: "unavailable", reason: "build" },
      { threadId: "b", kind: "unavailable", reason: "missing" },
    ]);
    write(join(b, "preview.png"), "image bytes");
    const result = await session.start();
    const image = result[1];
    if (image?.kind !== "image") throw new Error("Missing image");
    expect(await fetchAsset(image.url)).toMatchObject({ code: 200, body: "image bytes" });
    expect(await fetchAsset(image.url, "/script.js")).toMatchObject({ code: 404 });
  });

  it("does not re-open a comparison released during discovery", async () => {
    write(join(a, "index.html"), "First");
    const pending = session.start();
    session.close();
    expect(await pending).toEqual([]);
  });
});
