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

function fetchAsset(
  url: string,
  path = "/",
  method = "GET",
  wrongHost = false,
  extraHeaders: Record<string, string> = {},
) {
  const { port, host } = new URL(url);
  return new Promise<{
    code: number | undefined;
    body: string;
    policy?: string | undefined;
    headers: Record<string, string | string[] | undefined>;
  }>((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        agent: false,
        port,
        path,
        method,
        headers: { host: wrongHost ? "localhost" : host, ...extraHeaders },
      },
      (res) => {
        const raw: Buffer[] = [];
        res.on("data", (chunk: Buffer) => raw.push(chunk));
        res.on("end", () =>
          resolve({
            code: res.statusCode,
            body: Buffer.concat(raw).toString(),
            policy: String(res.headers["content-security-policy"]),
            headers: res.headers,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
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

  it("discovers storybook, SVG, GIF, video, audio, 3D, Mermaid, Markdown, CSV and JSON previews", async () => {
    write(join(a, "storybook-static/index.html"), "<h1>Storybook</h1>");
    write(join(b, "preview.svg"), "<svg><circle r='5'/></svg>");
    const [story, svg] = await session.start();
    expect(story).toMatchObject({ kind: "site", entry: "storybook-static/index.html" });
    expect(svg).toMatchObject({ kind: "image", entry: "preview.svg" });
    if (story?.kind !== "site" || svg?.kind !== "image") throw new Error("missing story/svg");
    const storyRes = await fetchAsset(story.url);
    expect(storyRes.policy).toContain("sandbox allow-scripts");
    expect(storyRes.policy).toContain("media-src data: blob:");
    const svgRes = await fetchAsset(svg.url);
    expect(svgRes.code).toBe(200);
    expect(svgRes.policy).toContain("sandbox;");
    expect(svgRes.policy).not.toContain("allow-scripts");
    expect(svgRes.headers["accept-ranges"]).toBe("bytes");
    session.close();

    const dir = (name: string) => {
      const p = join(temp, "project", name);
      mkdirSync(p, { recursive: true });
      return p;
    };
    const dGif = dir("gif");
    const dMp4 = dir("mp4");
    const dMp3 = dir("mp3");
    const dGlb = dir("glb");
    const dGltf = dir("gltf");
    const dMmd = dir("mmd");
    const dMd = dir("md");
    const dCsv = dir("csv");
    const dJson = dir("json");
    write(join(dGif, "preview.gif"), "GIF89a");
    write(join(dMp4, "preview.mp4"), "0123456789abcdef");
    write(join(dMp3, "preview.mp3"), "ID3-audio-payload");
    writeFileSync(join(dGlb, "preview.glb"), Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]));
    write(
      join(dGltf, "preview/preview.gltf"),
      '{"asset":{"version":"2.0"},"buffers":[{"uri":"mesh.bin","byteLength":4}]}',
    );
    write(join(dGltf, "preview/mesh.bin"), "BIN!");
    write(join(dMmd, "preview.mmd"), 'flowchart TD\nA["Start"] --> B["End"]');
    write(join(dMd, "preview.md"), "# Report\n\nHello **world**.");
    write(join(dCsv, "preview.csv"), "name,score\nA,10\nB,20\n");
    write(join(dJson, "preview.json"), '{"ok":true}');

    const mediaSession = new ArenaPreviewSession("req-media", "arena", [
      { threadId: "gif", worktreePath: dGif },
      { threadId: "mp4", worktreePath: dMp4 },
      { threadId: "mp3", worktreePath: dMp3 },
      { threadId: "glb", worktreePath: dGlb },
    ]);
    try {
      const [gif, mp4, mp3, glb] = await mediaSession.start();
      expect(gif).toMatchObject({ kind: "image", entry: "preview.gif" });
      expect(mp4).toMatchObject({ kind: "video", entry: "preview.mp4" });
      expect(mp3).toMatchObject({ kind: "audio", entry: "preview.mp3" });
      expect(glb).toMatchObject({ kind: "model3d", format: "glb", entry: "preview.glb" });
      if (mp4?.kind !== "video" || mp3?.kind !== "audio" || glb?.kind !== "model3d") {
        throw new Error("missing media results");
      }

      // HTTP Range streaming (206), 416 invalid range, and 304 If-None-Match precedence
      const fullVideo = await fetchAsset(mp4.url);
      expect(fullVideo.code).toBe(200);
      expect(fullVideo.headers["accept-ranges"]).toBe("bytes");
      expect(fullVideo.policy).not.toContain("allow-scripts");
      const etag = String(fullVideo.headers.etag ?? "");
      expect(etag).not.toBe("");

      const notMod = await fetchAsset(mp4.url, "/", "GET", false, {
        "if-none-match": etag,
        range: "bytes=0-3",
      });
      expect(notMod.code).toBe(304);

      const partial = await fetchAsset(mp4.url, "/", "GET", false, { range: "bytes=2-5" });
      expect(partial.code).toBe(206);
      expect(partial.body).toBe("2345");
      expect(partial.headers["content-range"]).toBe("bytes 2-5/16");
      expect(partial.headers["content-length"]).toBe("4");

      const tail = await fetchAsset(mp4.url, "/", "GET", false, { range: "bytes=-4" });
      expect(tail.code).toBe(206);
      expect(tail.body).toBe("cdef");
      expect(tail.headers["content-range"]).toBe("bytes 12-15/16");

      const openEnd = await fetchAsset(mp3.url, "/", "GET", false, { range: "bytes=4-" });
      expect(openEnd.code).toBe(206);
      expect(openEnd.body).toBe("audio-payload");

      for (const badRange of ["bytes=99-120", "bytes=8-3", "bytes=0-1,2-3", "bytes=-0"]) {
        const bad = await fetchAsset(mp4.url, "/", "GET", false, { range: badRange });
        expect(bad.code, badRange).toBe(416);
        expect(bad.headers["content-range"]).toBe("bytes */16");
      }

      // 3D model allows loopback CORS only
      const okCors = await fetchAsset(glb.url, "/", "GET", false, {
        origin: "http://localhost:5173",
      });
      expect(okCors.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
      const blockedCors = await fetchAsset(glb.url, "/", "GET", false, {
        origin: "https://evil.example",
      });
      expect(blockedCors.headers["access-control-allow-origin"]).toBe("null");
    } finally {
      mediaSession.close();
    }

    const gltfSession = new ArenaPreviewSession("req-gltf", "arena", [
      { threadId: "gltf", worktreePath: dGltf },
    ]);
    try {
      const [gltf] = await gltfSession.start();
      if (gltf?.kind !== "model3d") throw new Error("missing gltf");
      expect(gltf.format).toBe("gltf");
      expect(await fetchAsset(gltf.url, "/mesh.bin")).toMatchObject({ code: 200, body: "BIN!" });
      expect(await fetchAsset(gltf.url, "/script.js")).toMatchObject({ code: 404 });
    } finally {
      gltfSession.close();
    }

    // Text-only candidates return directly without opening an HTTP port
    const textSession = new ArenaPreviewSession("req-text", "arena", [
      { threadId: "mmd", worktreePath: dMmd },
      { threadId: "md", worktreePath: dMd },
      { threadId: "csv", worktreePath: dCsv },
      { threadId: "json", worktreePath: dJson },
    ]);
    try {
      const textResults = await textSession.start();
      expect(textSession.port).toBe(null);
      expect(textResults).toMatchObject([
        { threadId: "mmd", kind: "diagram", entry: "preview.mmd" },
        { threadId: "md", kind: "markdown", entry: "preview.md" },
        { threadId: "csv", kind: "table", format: "csv", entry: "preview.csv" },
        { threadId: "json", kind: "data", language: "json", entry: "preview.json" },
      ]);
    } finally {
      textSession.close();
    }
  });

  it("packages inline media tags, standalone media/3D/text, and rejects invalid UTF-8, NUL, oversized text and bad GLB magic", async () => {
    write(
      join(a, "preview.html"),
      '<video src="./clip.mp4"></video><audio src="./track.mp3"></audio><video><source src="./alt.webm" type="video/webm"></video>',
    );
    write(join(a, "clip.mp4"), "MP4DATA");
    write(join(a, "track.mp3"), "MP3DATA");
    write(join(a, "alt.webm"), "WEBMDATA");
    writeFileSync(join(b, "preview.glb"), Buffer.from([0x67, 0x6c, 0x54, 0x46, 0, 0, 0, 0]));

    const [site, model] = await buildInlineArenaPreviews(session.candidates);
    if (site?.kind !== "site" || model?.kind !== "model3d") throw new Error("missing inline");
    expect(site.srcdoc).toContain("media-src data: blob:");
    expect(site.srcdoc).toContain("data:video/mp4;base64,");
    expect(site.srcdoc).toContain("data:audio/mpeg;base64,");
    expect(site.srcdoc).toContain("data:video/webm;base64,");
    expect(model.format).toBe("glb");
    expect(model.dataUrl).toMatch(/^data:model\/gltf-binary;base64,/);

    const badDir = (name: string) => {
      const p = join(temp, "project", name);
      mkdirSync(p, { recursive: true });
      return p;
    };
    const badGlb = badDir("bad-glb");
    const badUtf8 = badDir("bad-utf8");
    const nulMd = badDir("nul-md");
    const hugeMd = badDir("huge-md");
    writeFileSync(join(badGlb, "preview.glb"), Buffer.from("NOT_GLTF"));
    writeFileSync(join(badUtf8, "preview.md"), Buffer.from([0xff, 0xfe, 0xfd]));
    writeFileSync(join(nulMd, "preview.md"), Buffer.from("hello\0world"));
    write(join(hugeMd, "preview.md"), "a".repeat(512 * 1024 + 1));

    const badCandidates = [
      { threadId: "bad-glb", worktreePath: badGlb },
      { threadId: "bad-utf8", worktreePath: badUtf8 },
      { threadId: "nul-md", worktreePath: nulMd },
      { threadId: "huge-md", worktreePath: hugeMd },
    ];
    expect(await buildInlineArenaPreviews(badCandidates)).toEqual([
      { threadId: "bad-glb", kind: "unavailable", reason: "unreadable" },
      { threadId: "bad-utf8", kind: "unavailable", reason: "unreadable" },
      { threadId: "nul-md", kind: "unavailable", reason: "unreadable" },
      { threadId: "huge-md", kind: "unavailable", reason: "too-large" },
    ]);
    const localBad = new ArenaPreviewSession("req-bad", "arena", badCandidates);
    try {
      expect(await localBad.start()).toEqual([
        { threadId: "bad-glb", kind: "unavailable", reason: "unreadable" },
        { threadId: "bad-utf8", kind: "unavailable", reason: "unreadable" },
        { threadId: "nul-md", kind: "unavailable", reason: "unreadable" },
        { threadId: "huge-md", kind: "unavailable", reason: "too-large" },
      ]);
      expect(localBad.port).toBe(null);
    } finally {
      localBad.close();
    }
  });

  it("skips BOM-only empty text previews and sanitizes/inlines .gltf URIs safely", async () => {
    const dir = (name: string) => {
      const p = join(temp, "project", name);
      mkdirSync(p, { recursive: true });
      return p;
    };
    // 3-byte UTF-8 BOM only: must never emit text: "" or break sibling candidates
    const bomOnly = dir("bom-only");
    const bomFallback = dir("bom-fallback");
    writeFileSync(join(bomOnly, "preview.md"), Buffer.from([0xef, 0xbb, 0xbf]));
    writeFileSync(join(bomFallback, "preview.md"), Buffer.from([0xef, 0xbb, 0xbf]));
    write(join(bomFallback, "preview.json"), '{"ok":true}');

    const bomCandidates = [
      { threadId: "bom-only", worktreePath: bomOnly },
      { threadId: "bom-fallback", worktreePath: bomFallback },
    ];
    expect(await buildInlineArenaPreviews(bomCandidates)).toMatchObject([
      { threadId: "bom-only", kind: "unavailable", reason: "unreadable" },
      { threadId: "bom-fallback", kind: "data", language: "json", entry: "preview.json" },
    ]);
    const bomSession = new ArenaPreviewSession("req-bom", "arena", bomCandidates);
    try {
      expect(await bomSession.start()).toMatchObject([
        { threadId: "bom-only", kind: "unavailable", reason: "unreadable" },
        { threadId: "bom-fallback", kind: "data", language: "json", entry: "preview.json" },
      ]);
      expect(bomSession.port).toBe(null);
    } finally {
      bomSession.close();
    }

    // Inline .gltf: inlines local .bin and raster .png, blocks external/traversal/SVG URIs
    const gltfOk = dir("gltf-ok");
    write(
      join(gltfOk, "preview/preview.gltf"),
      JSON.stringify({
        asset: { version: "2.0" },
        buffers: [{ uri: "mesh.bin", byteLength: 4 }],
        images: [{ uri: "tex.png" }],
      }),
    );
    write(join(gltfOk, "preview/mesh.bin"), "BIN!");
    write(join(gltfOk, "preview/tex.png"), "PNG!");
    write(join(gltfOk, "preview/bad.svg"), "<svg/>");

    const gltfExt = dir("gltf-ext");
    write(
      join(gltfExt, "preview/preview.gltf"),
      JSON.stringify({
        asset: { version: "2.0" },
        buffers: [{ uri: "https://evil.test/steal.bin" }],
      }),
    );
    const gltfSvgData = dir("gltf-svg-data");
    write(
      join(gltfSvgData, "preview/preview.gltf"),
      JSON.stringify({
        asset: { version: "2.0" },
        images: [{ uri: "data:image/svg+xml;base64,PHN2Zy8+" }],
      }),
    );
    const gltfTraversal = dir("gltf-traversal");
    write(join(gltfTraversal, "secret.bin"), "SECRET");
    write(
      join(gltfTraversal, "preview/preview.gltf"),
      JSON.stringify({
        asset: { version: "2.0" },
        buffers: [{ uri: "../secret.bin" }],
      }),
    );

    const [okRes, extRes, svgDataRes, travRes] = await buildInlineArenaPreviews([
      { threadId: "ok", worktreePath: gltfOk },
      { threadId: "ext", worktreePath: gltfExt },
      { threadId: "svg", worktreePath: gltfSvgData },
      { threadId: "trav", worktreePath: gltfTraversal },
    ]);
    expect(okRes?.kind).toBe("model3d");
    if (okRes?.kind !== "model3d" || !okRes.dataUrl) throw new Error("missing inlined gltf");
    const decodedGltf = JSON.parse(
      Buffer.from(okRes.dataUrl.split(",")[1] ?? "", "base64").toString("utf8"),
    ) as { buffers: { uri: string }[]; images: { uri: string }[] };
    expect(decodedGltf.buffers[0]?.uri).toBe("data:application/octet-stream;base64,QklOIQ==");
    expect(decodedGltf.images[0]?.uri).toBe("data:image/png;base64,UE5HIQ==");
    expect(extRes).toEqual({ threadId: "ext", kind: "unavailable", reason: "unreadable" });
    expect(svgDataRes).toEqual({ threadId: "svg", kind: "unavailable", reason: "unreadable" });
    expect(travRes).toEqual({ threadId: "trav", kind: "unavailable", reason: "unreadable" });

    // Local .gltf server also blocks sibling .svg textures while allowing .bin and .png
    const gltfLocal = new ArenaPreviewSession("req-gltf-local", "arena", [
      { threadId: "ok", worktreePath: gltfOk },
    ]);
    try {
      const [localGltf] = await gltfLocal.start();
      if (localGltf?.kind !== "model3d") throw new Error("missing local gltf");
      expect(await fetchAsset(localGltf.url, "/mesh.bin")).toMatchObject({
        code: 200,
        body: "BIN!",
      });
      expect(await fetchAsset(localGltf.url, "/tex.png")).toMatchObject({
        code: 200,
        body: "PNG!",
      });
      expect(await fetchAsset(localGltf.url, "/bad.svg")).toMatchObject({ code: 404 });
    } finally {
      gltfLocal.close();
    }
  });

  it("blocks project data/source files from root HTML, serves root preview.gltf sibling buffers, and honors If-Range", async () => {
    // 1. Root HTML must block data/, models/, and non-web text formats (.csv, .sql, .yaml, .txt, .md)
    write(join(a, "preview.html"), "<b>Root HTML</b>");
    write(join(a, "data/customers.csv"), "id,email\n1,a@example.com");
    write(join(a, "models/schema.sql"), "CREATE TABLE users (id INT);");
    write(join(a, "assets/secrets.yaml"), "token: secret");
    write(join(a, "assets/dump.sql"), "SELECT 1;");
    write(join(a, "assets/users.csv"), "a,b\n1,2");
    write(join(a, "assets/notes.txt"), "private notes");
    write(join(a, "assets/app.js"), "console.log('ok')");
    const htmlSession = new ArenaPreviewSession("req-root-html", "arena", [
      { threadId: "a", worktreePath: a },
    ]);
    try {
      const [site] = await htmlSession.start();
      if (site?.kind !== "site") throw new Error("missing site");
      expect(await fetchAsset(site.url, "/assets/app.js")).toMatchObject({ code: 200 });
      for (const blocked of [
        "/data/customers.csv",
        "/models/schema.sql",
        "/assets/secrets.yaml",
        "/assets/dump.sql",
        "/assets/users.csv",
        "/assets/notes.txt",
      ]) {
        expect(await fetchAsset(site.url, blocked), blocked).toMatchObject({ code: 404 });
      }
    } finally {
      htmlSession.close();
    }

    // 2. Root preview.gltf referencing sibling mesh.bin & tex.png works both locally and remotely
    const dir = (name: string) => {
      const p = join(temp, "project", name);
      mkdirSync(p, { recursive: true });
      return p;
    };
    const rootGltfDir = dir("root-gltf");
    write(
      join(rootGltfDir, "preview.gltf"),
      JSON.stringify({
        asset: { version: "2.0" },
        buffers: [{ uri: "mesh.bin", byteLength: 4 }],
        images: [{ uri: "tex.png" }],
      }),
    );
    write(join(rootGltfDir, "mesh.bin"), "RBIN");
    write(join(rootGltfDir, "tex.png"), "RPNG");
    write(join(rootGltfDir, "unreferenced.bin"), "NOPE");
    write(join(rootGltfDir, "bad.svg"), "<svg/>");

    const [inlineRootGltf] = await buildInlineArenaPreviews([
      { threadId: "rg", worktreePath: rootGltfDir },
    ]);
    expect(inlineRootGltf?.kind).toBe("model3d");
    if (inlineRootGltf?.kind !== "model3d" || !inlineRootGltf.dataUrl) {
      throw new Error("missing inline root gltf");
    }
    const parsedInline = JSON.parse(
      Buffer.from(inlineRootGltf.dataUrl.split(",")[1] ?? "", "base64").toString("utf8"),
    ) as { buffers: { uri: string }[]; images: { uri: string }[] };
    expect(parsedInline.buffers[0]?.uri).toBe("data:application/octet-stream;base64,UkJJTg==");
    expect(parsedInline.images[0]?.uri).toBe("data:image/png;base64,UlBORw==");

    const rootGltfSession = new ArenaPreviewSession("req-root-gltf", "arena", [
      { threadId: "rg", worktreePath: rootGltfDir },
    ]);
    try {
      const [localRootGltf] = await rootGltfSession.start();
      if (localRootGltf?.kind !== "model3d") throw new Error("missing local root gltf");
      expect(await fetchAsset(localRootGltf.url, "/mesh.bin")).toMatchObject({
        code: 200,
        body: "RBIN",
      });
      expect(await fetchAsset(localRootGltf.url, "/tex.png")).toMatchObject({
        code: 200,
        body: "RPNG",
      });
      expect(await fetchAsset(localRootGltf.url, "/unreferenced.bin")).toMatchObject({ code: 404 });
      expect(await fetchAsset(localRootGltf.url, "/bad.svg")).toMatchObject({ code: 404 });
    } finally {
      rootGltfSession.close();
    }

    // 3. If-Range precondition: matching strong ETag -> 206; stale/weak/date -> 200 full body
    const mediaDir = dir("if-range-mp4");
    write(join(mediaDir, "preview.mp4"), "0123456789abcdef");
    const rangeSession = new ArenaPreviewSession("req-if-range", "arena", [
      { threadId: "vid", worktreePath: mediaDir },
    ]);
    try {
      const [vid] = await rangeSession.start();
      if (vid?.kind !== "video") throw new Error("missing video");
      const full = await fetchAsset(vid.url);
      const etag = String(full.headers.etag ?? "");
      expect(etag).not.toBe("");

      const matched = await fetchAsset(vid.url, "/", "GET", false, {
        range: "bytes=2-5",
        "if-range": etag,
      });
      expect(matched.code).toBe(206);
      expect(matched.body).toBe("2345");

      for (const staleHeader of ['"a-stale-etag"', `W/${etag}`, "Wed, 21 Oct 2015 07:28:00 GMT"]) {
        const fallback = await fetchAsset(vid.url, "/", "GET", false, {
          range: "bytes=2-5",
          "if-range": staleHeader,
        });
        expect(fallback.code, staleHeader).toBe(200);
        expect(fallback.body, staleHeader).toBe("0123456789abcdef");
      }
    } finally {
      rangeSession.close();
    }
  });

  it("discovers and serves extended audio preview formats (.flac, .opus, .aac, .aiff, .weba) locally and inline", async () => {
    const formats = [
      { id: "flac", entry: "preview.flac", mime: "audio/flac", payload: "fLaCdata" },
      { id: "opus", entry: "preview.opus", mime: "audio/ogg", payload: "OggS\0opus" },
      { id: "aac", entry: "preview.aac", mime: "audio/aac", payload: "ADIFdata" },
      { id: "aiff", entry: "preview.aiff", mime: "audio/aiff", payload: "FORM0000AIFF" },
      { id: "weba", entry: "preview.weba", mime: "audio/webm", payload: "WEBMaudio" },
    ] as const;

    const candidates = formats.map((f) => {
      const worktreePath = join(temp, "project", `audio-${f.id}`);
      mkdirSync(worktreePath, { recursive: true });
      write(join(worktreePath, f.entry), f.payload);
      return { threadId: f.id, worktreePath };
    });

    const localSession = new ArenaPreviewSession("req-ext-audio", "arena", candidates);
    try {
      const localResults = await localSession.start();
      for (let i = 0; i < formats.length; i += 1) {
        const f = formats[i];
        const res = localResults[i];
        if (!f || !res || res.kind !== "audio" || !("url" in res) || !res.url) {
          throw new Error(`missing local audio preview for ${f?.entry}`);
        }
        expect(res.entry).toBe(f.entry);
        const fetched = await fetchAsset(res.url);
        expect(fetched.code).toBe(200);
        expect(fetched.headers["content-type"]).toBe(f.mime);
        expect(fetched.body).toBe(f.payload);
      }
    } finally {
      localSession.close();
    }

    const inlineResults = await buildInlineArenaPreviews(candidates);
    for (let i = 0; i < formats.length; i += 1) {
      const f = formats[i];
      const res = inlineResults[i];
      if (!f || !res || res.kind !== "audio" || !res.dataUrl) {
        throw new Error(`missing inline audio preview for ${f?.entry}`);
      }
      expect(res.entry).toBe(f.entry);
      expect(res.dataUrl).toBe(
        `data:${f.mime};base64,${Buffer.from(f.payload).toString("base64")}`,
      );
    }
  });
});
