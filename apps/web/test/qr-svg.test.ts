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

  it("handles UTF-8 strings with ECI 26 header, round-trips Japanese pairing JSON from SVG, omits ECI for ASCII, and rejects oversized payloads", () => {
    const utf8 = encodeQrMatrix("日本語ペアリング情報🚀");
    expect(utf8.version).toBeGreaterThanOrEqual(1);
    expect(utf8.moduleCount).toBe(17 + 4 * utf8.version);

    // Minimal independent ISO/IEC 18004 decoder reading format bits, unmasking, de-interleaving, and segment headers
    const ALIGN_POS: readonly (readonly number[])[] = [
      [],
      [],
      [6, 18],
      [6, 22],
      [6, 26],
      [6, 30],
      [6, 34],
      [6, 22, 38],
      [6, 24, 42],
      [6, 26, 46],
      [6, 28, 50],
      [6, 30, 54],
      [6, 32, 58],
      [6, 34, 62],
      [6, 26, 46, 66],
      [6, 26, 48, 70],
      [6, 26, 50, 74],
      [6, 30, 54, 78],
      [6, 30, 56, 82],
      [6, 30, 58, 86],
      [6, 34, 62, 90],
    ];
    const M_SPECS: Readonly<
      Record<number, { g1Blocks: number; g1Data: number; g2Blocks: number; g2Data: number }>
    > = {
      1: { g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0 },
      2: { g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0 },
      3: { g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0 },
      11: { g1Blocks: 1, g1Data: 50, g2Blocks: 4, g2Data: 51 },
      12: { g1Blocks: 6, g1Data: 36, g2Blocks: 2, g2Data: 37 },
      13: { g1Blocks: 8, g1Data: 37, g2Blocks: 1, g2Data: 38 },
      14: { g1Blocks: 4, g1Data: 40, g2Blocks: 5, g2Data: 41 },
      15: { g1Blocks: 5, g1Data: 41, g2Blocks: 5, g2Data: 42 },
    };

    const decodeSegments = (
      text: string,
    ): {
      hasEci: boolean;
      eciAssignment: number | null;
      decodedText: string;
      dataCodewords: readonly number[];
      ecCodewords: readonly number[];
    } => {
      const rendered = renderQrSvg(text, { margin: 4 });
      const size = rendered.moduleCount;
      const version = (size - 17) / 4;
      const spec = M_SPECS[version];
      if (!spec) {
        throw new Error(`Add M_SPECS entry for version ${version}`);
      }

      // Reconstruct boolean matrix from SVG <path d="..."> rect runs
      const grid: boolean[][] = Array.from({ length: size }, () =>
        Array<boolean>(size).fill(false),
      );
      const rectRe = /M(\d+) (\d+)h(\d+)v1h-\d+z/g;
      for (const match of rendered.pathD.matchAll(rectRe)) {
        const col = Number(match[1]) - 4;
        const row = Number(match[2]) - 4;
        const width = Number(match[3]);
        for (let dc = 0; dc < width; dc += 1) {
          const targetRow = grid[row];
          if (targetRow) {
            targetRow[col + dc] = true;
          }
        }
      }

      // Read 15-bit format info around top-left finder
      const formatBits: number[] = [];
      for (let i = 0; i <= 5; i += 1) formatBits.push(grid[8]?.[i] ? 1 : 0);
      formatBits.push(grid[8]?.[7] ? 1 : 0);
      formatBits.push(grid[8]?.[8] ? 1 : 0);
      formatBits.push(grid[7]?.[8] ? 1 : 0);
      for (let i = 5; i >= 0; i -= 1) formatBits.push(grid[i]?.[8] ? 1 : 0);
      let rawFmt = 0;
      for (const b of formatBits) rawFmt = (rawFmt << 1) | b;
      const unmaskedFmt = rawFmt ^ 0x5412;
      const maskId = (unmaskedFmt >>> 10) & 0b111;

      const isReserved = (r: number, c: number): boolean => {
        if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8)) {
          return true;
        }
        if (r === 6 || c === 6) return true;
        if (version >= 7 && ((r <= 5 && c >= size - 11) || (c <= 5 && r >= size - 11))) {
          return true;
        }
        for (const ar of ALIGN_POS[version] ?? []) {
          for (const ac of ALIGN_POS[version] ?? []) {
            if (
              (ar <= 8 && ac <= 8) ||
              (ar <= 8 && ac >= size - 8) ||
              (ar >= size - 8 && ac <= 8)
            ) {
              continue;
            }
            if (Math.abs(r - ar) <= 2 && Math.abs(c - ac) <= 2) return true;
          }
        }
        return false;
      };

      const maskFlip = (r: number, c: number): boolean => {
        switch (maskId) {
          case 0:
            return (r + c) % 2 === 0;
          case 1:
            return r % 2 === 0;
          case 2:
            return c % 3 === 0;
          case 3:
            return (r + c) % 3 === 0;
          case 4:
            return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
          case 5:
            return ((r * c) % 2) + ((r * c) % 3) === 0;
          case 6:
            return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
          case 7:
            return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
          default:
            return false;
        }
      };

      const rawBits: number[] = [];
      let dirUp = true;
      for (let col = size - 1; col > 0; col -= 2) {
        if (col === 6) col -= 1;
        for (let offset = 0; offset < size; offset += 1) {
          const r = dirUp ? size - 1 - offset : offset;
          for (const c of [col, col - 1]) {
            if (!isReserved(r, c)) {
              const dark = grid[r]?.[c] ?? false;
              rawBits.push(dark !== maskFlip(r, c) ? 1 : 0);
            }
          }
        }
        dirUp = !dirUp;
      }

      const codewords: number[] = [];
      for (let i = 0; i + 8 <= rawBits.length; i += 8) {
        let byte = 0;
        for (let b = 0; b < 8; b += 1) byte = (byte << 1) | (rawBits[i + b] ?? 0);
        codewords.push(byte);
      }

      // De-interleave data blocks
      const blocks: number[][] = [];
      for (let i = 0; i < spec.g1Blocks; i += 1) blocks.push([]);
      for (let i = 0; i < spec.g2Blocks; i += 1) blocks.push([]);
      const maxLen = Math.max(spec.g1Data, spec.g2Data);
      let cwIdx = 0;
      for (let i = 0; i < maxLen; i += 1) {
        for (let b = 0; b < blocks.length; b += 1) {
          const blockLimit = b < spec.g1Blocks ? spec.g1Data : spec.g2Data;
          if (i < blockLimit) {
            blocks[b]?.push(codewords[cwIdx++] ?? 0);
          }
        }
      }
      const dataBytes = blocks.flat();
      const dataBits: number[] = [];
      for (const byte of dataBytes) {
        for (let bit = 7; bit >= 0; bit -= 1) dataBits.push((byte >>> bit) & 1);
      }
      let cursor = 0;
      const takeBits = (n: number): number => {
        let val = 0;
        for (let i = 0; i < n; i += 1) val = (val << 1) | (dataBits[cursor++] ?? 0);
        return val;
      };

      let hasEci = false;
      let eciAssignment: number | null = null;
      let mode = takeBits(4);
      if (mode === 0b0111) {
        hasEci = true;
        eciAssignment = takeBits(8);
        mode = takeBits(4);
      }
      expect(mode).toBe(0b0100);
      const countBits = version <= 9 ? 8 : 16;
      const len = takeBits(countBits);
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) out[i] = takeBits(8);
      return {
        hasEci,
        eciAssignment,
        decodedText: new TextDecoder().decode(out),
        dataCodewords: dataBytes,
        ecCodewords: codewords.slice(dataBytes.length),
      };
    };

    const asciiDecoded = decodeSegments("pair://ascii-only-1");
    expect({
      hasEci: asciiDecoded.hasEci,
      eciAssignment: asciiDecoded.eciAssignment,
      decodedText: asciiDecoded.decodedText,
    }).toEqual({
      hasEci: false,
      eciAssignment: null,
      decodedText: "pair://ascii-only-1",
    });

    // Known ISO/IEC 18004 Version 1-M byte-mode reference vector ("Hello, world!")
    // independently verifying both data codewords and all 10 Reed-Solomon ECC codewords.
    const helloDecoded = decodeSegments("Hello, world!");
    expect(helloDecoded.decodedText).toBe("Hello, world!");
    expect(helloDecoded.dataCodewords).toEqual([
      64, 212, 134, 86, 198, 198, 242, 194, 7, 118, 247, 38, 198, 66, 16, 236,
    ]);
    expect(helloDecoded.ecCodewords).toEqual([156, 77, 46, 109, 108, 236, 155, 75, 48, 94]);

    const japaneseTicket = JSON.stringify({
      v: 1,
      hostId: "01JFA1234567890ABCDEFGHJKM",
      hostName: "東京オフィス MacStudio",
      hostPubKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      ticketId: "tkt_01JFA",
      ticketSecret: "sec_01JFA",
      expiresAt: 1798000000000,
      suggestedDeviceName: "私のiPhone",
      scope: "full",
      routes: [{ kind: "lan", wsUrl: "ws://192.168.1.42:43121/ws", label: "東京LAN" }],
    });
    const jpDecoded = decodeSegments(japaneseTicket);
    expect(jpDecoded.hasEci).toBe(true);
    expect(jpDecoded.eciAssignment).toBe(26);
    expect(jpDecoded.decodedText).toBe(japaneseTicket);

    const oversized = "x".repeat(900);
    expect(() => encodeQrMatrix(oversized, { eccLevel: "L" })).toThrow(/Version 20 capacity/);
  });

  it("exposes enumerable lazy svg and svgDataUri getters with stable cached output", () => {
    const rendered = renderQrSvg("https://anyprojects.dev/lazy-qr", {
      margin: 2,
      darkColor: "#111111",
      lightColor: "#fefefe",
    });
    const svgDesc = Object.getOwnPropertyDescriptor(rendered, "svg");
    const uriDesc = Object.getOwnPropertyDescriptor(rendered, "svgDataUri");
    expect(svgDesc?.enumerable).toBe(true);
    expect(typeof svgDesc?.get).toBe("function");
    expect(uriDesc?.enumerable).toBe(true);
    expect(typeof uriDesc?.get).toBe("function");

    const svg1 = rendered.svg;
    const svg2 = rendered.svg;
    expect(svg1).toBe(svg2);
    expect(svg1).toContain(`d="${rendered.pathD}"`);
    expect(rendered.svgDataUri).toBe(`data:image/svg+xml;utf8,${encodeURIComponent(svg1)}`);
    expect(rendered.svgDataUri).toBe(rendered.svgDataUri);
  });
});
