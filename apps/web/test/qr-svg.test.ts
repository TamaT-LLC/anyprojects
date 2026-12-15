import { describe, expect, it } from "vitest";
import { encodeQrMatrix, renderQrSvg } from "../src/qr-svg.js";

function assertFinderPattern(modules: readonly (readonly boolean[])[], top: number, left: number) {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      const expected = isBorder || isCenter;
      expect(modules[top + dr]?.[left + dc]).toBe(expected);
    }
  }
}

function assertSeparator(
  modules: readonly (readonly boolean[])[],
  size: number,
  corner: "tl" | "tr" | "bl",
) {
  if (corner === "tl") {
    for (let i = 0; i <= 7; i += 1) {
      expect(modules[7]?.[i]).toBe(false);
      expect(modules[i]?.[7]).toBe(false);
    }
  } else if (corner === "tr") {
    for (let i = 0; i <= 7; i += 1) {
      expect(modules[7]?.[size - 8 + i]).toBe(false);
      expect(modules[i]?.[size - 8]).toBe(false);
    }
  } else {
    for (let i = 0; i <= 7; i += 1) {
      expect(modules[size - 8]?.[i]).toBe(false);
      expect(modules[size - 8 + i]?.[7]).toBe(false);
    }
  }
}

describe("qr-svg pure TypeScript QR encoder", () => {
  it("encodes short payloads into Version 1 (21x21) with valid finder, separator, and timing patterns", () => {
    const matrix = encodeQrMatrix("pair://host1");
    expect(matrix.version).toBe(1);
    expect(matrix.moduleCount).toBe(21);
    expect(matrix.eccLevel).toBe("M");
    expect(matrix.modules).toHaveLength(21);
    for (const row of matrix.modules) {
      expect(row).toHaveLength(21);
    }

    assertFinderPattern(matrix.modules, 0, 0);
    assertFinderPattern(matrix.modules, 0, 14);
    assertFinderPattern(matrix.modules, 14, 0);
    assertSeparator(matrix.modules, 21, "tl");
    assertSeparator(matrix.modules, 21, "tr");
    assertSeparator(matrix.modules, 21, "bl");

    // Timing patterns on row 6 and col 6 between separators.
    for (let i = 8; i < 21 - 8; i += 1) {
      const expectedDark = i % 2 === 0;
      expect(matrix.modules[6]?.[i]).toBe(expectedDark);
      expect(matrix.modules[i]?.[6]).toBe(expectedDark);
    }
    // Fixed dark module at (4*V + 9, 8) = (13, 8).
    expect(matrix.modules[13]?.[8]).toBe(true);
  });

  it("places alignment patterns cleanly for Version >= 2 payloads", () => {
    const matrix = encodeQrMatrix("anyprojects://pair/host-01");
    expect(matrix.version).toBe(2);
    expect(matrix.moduleCount).toBe(25);
    // Version 2 alignment pattern centered at (18, 18) is a 5x5 concentric square.
    for (let dr = -2; dr <= 2; dr += 1) {
      for (let dc = -2; dc <= 2; dc += 1) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        expect(matrix.modules[18 + dr]?.[18 + dc]).toBe(dist === 2 || dist === 0);
      }
    }
  });

  it("relies cleanly on Versions 1..20 auto-sizing for ~450-byte JSON pairing payloads", () => {
    const pairingPayload = JSON.stringify({
      v: 1,
      hostId: "01JFA1234567890ABCDEFGHJKM",
      hostName: "Takehiro MacBook Pro (Tokyo Studio)",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      pairingToken: "ap_pair_9f8e7d6c5b4a39281716151413121110",
      routes: {
        local: "ws://192.168.1.42:4312/ws",
        tailscale: "wss://macbook-pro.tail1234.ts.net/ws",
        cloudflare: "wss://anyprojects-dev.trycloudflare.com/ws",
        relay: "wss://relay.anyprojects.dev/r/01JFA1234567890ABCDEFGHJKM",
      },
      expiresAt: 1798000000000,
    });
    const byteLength = new TextEncoder().encode(pairingPayload).length;
    expect(byteLength).toBeGreaterThan(400);
    expect(byteLength).toBeLessThan(500);

    const matrixM = encodeQrMatrix(pairingPayload, { eccLevel: "M" });
    expect(matrixM.version).toBeGreaterThanOrEqual(14);
    expect(matrixM.version).toBeLessThanOrEqual(20);
    expect(matrixM.moduleCount).toBe(17 + 4 * matrixM.version);
    assertFinderPattern(matrixM.modules, 0, 0);
    assertFinderPattern(matrixM.modules, 0, matrixM.moduleCount - 7);
    assertFinderPattern(matrixM.modules, matrixM.moduleCount - 7, 0);

    for (let i = 8; i < matrixM.moduleCount - 8; i += 1) {
      const expectedDark = i % 2 === 0;
      expect(matrixM.modules[6]?.[i]).toBe(expectedDark);
      expect(matrixM.modules[i]?.[6]).toBe(expectedDark);
    }

    const matrixL = encodeQrMatrix(pairingPayload, { eccLevel: "L" });
    expect(matrixL.version).toBeLessThanOrEqual(matrixM.version);
    expect(matrixL.moduleCount).toBe(17 + 4 * matrixL.version);
  });

  it("renders crisp SVG path data, XML SVG string, and data URI with quiet zone", () => {
    const rendered = renderQrSvg("https://anyprojects.dev/pair?v=1", {
      margin: 4,
      darkColor: "#09090b",
      lightColor: "#fafafa",
    });

    expect(rendered.totalSize).toBe(rendered.moduleCount + 8);
    expect(rendered.viewBox).toBe(`0 0 ${rendered.totalSize} ${rendered.totalSize}`);
    expect(rendered.pathD.startsWith("M")).toBe(true);
    expect(rendered.svg).toContain('shape-rendering="crispEdges"');
    expect(rendered.svg).toContain(`viewBox="${rendered.viewBox}"`);
    expect(rendered.svg).toContain('fill="#09090b"');
    expect(rendered.svg).toContain('fill="#fafafa"');
    expect(rendered.svgDataUri.startsWith("data:image/svg+xml;utf8,")).toBe(true);
  });

  it("handles UTF-8 strings and rejects payloads larger than Version 20 capacity", () => {
    const utf8 = encodeQrMatrix("日本語ペアリング情報🚀");
    expect(utf8.version).toBeGreaterThanOrEqual(1);
    expect(utf8.moduleCount).toBe(17 + 4 * utf8.version);

    const oversized = "x".repeat(900);
    expect(() => encodeQrMatrix(oversized, { eccLevel: "L" })).toThrow(/Version 20 capacity/);
  });
});
