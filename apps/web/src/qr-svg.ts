/**
 * Zero-dependency pure TypeScript QR Code generator (ISO/IEC 18004).
 * Supports Byte mode (UTF-8), ECC Levels L and M, Versions 1..20 with auto-sizing,
 * standard 8-mask penalty evaluation, BCH format/version info, and crisp SVG output.
 */

export type QrEccLevel = "L" | "M";

export interface EncodeQrOptions {
  readonly eccLevel?: QrEccLevel | undefined;
}

export interface QrMatrix {
  readonly version: number;
  readonly moduleCount: number;
  readonly eccLevel: QrEccLevel;
  readonly modules: readonly (readonly boolean[])[];
}

export interface RenderQrSvgOptions extends EncodeQrOptions {
  readonly margin?: number | undefined;
  readonly darkColor?: string | undefined;
  readonly lightColor?: string | undefined;
}

export interface RenderedQrSvg {
  readonly version: number;
  readonly eccLevel: QrEccLevel;
  readonly moduleCount: number;
  readonly totalSize: number;
  readonly viewBox: string;
  readonly pathD: string;
  readonly svg: string;
  readonly svgDataUri: string;
}

interface EccSpec {
  readonly dataCodewords: number;
  readonly ecPerBlock: number;
  readonly g1Blocks: number;
  readonly g1Data: number;
  readonly g2Blocks: number;
  readonly g2Data: number;
}

const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [], // placeholder 0
  [], // V1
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

// ISO/IEC 18004 Table 9 for Versions 1..20, Levels L and M.
const ECC_SPECS_L: readonly (EccSpec | undefined)[] = [
  undefined,
  { dataCodewords: 19, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 34, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 55, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 80, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 108, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 136, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 156, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 194, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 232, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 274, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69 },
  { dataCodewords: 324, ecPerBlock: 20, g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 370, ecPerBlock: 24, g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93 },
  { dataCodewords: 428, ecPerBlock: 26, g1Blocks: 4, g1Data: 107, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 461, ecPerBlock: 30, g1Blocks: 3, g1Data: 115, g2Blocks: 1, g2Data: 116 },
  { dataCodewords: 523, ecPerBlock: 22, g1Blocks: 5, g1Data: 87, g2Blocks: 1, g2Data: 88 },
  { dataCodewords: 589, ecPerBlock: 24, g1Blocks: 5, g1Data: 98, g2Blocks: 1, g2Data: 99 },
  { dataCodewords: 647, ecPerBlock: 28, g1Blocks: 1, g1Data: 107, g2Blocks: 5, g2Data: 108 },
  { dataCodewords: 721, ecPerBlock: 30, g1Blocks: 5, g1Data: 120, g2Blocks: 1, g2Data: 121 },
  { dataCodewords: 795, ecPerBlock: 28, g1Blocks: 3, g1Data: 113, g2Blocks: 4, g2Data: 114 },
  { dataCodewords: 861, ecPerBlock: 28, g1Blocks: 3, g1Data: 107, g2Blocks: 5, g2Data: 108 },
];

const ECC_SPECS_M: readonly (EccSpec | undefined)[] = [
  undefined,
  { dataCodewords: 16, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 28, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 44, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 64, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 86, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 108, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 124, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0 },
  { dataCodewords: 154, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39 },
  { dataCodewords: 182, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37 },
  { dataCodewords: 216, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44 },
  { dataCodewords: 254, ecPerBlock: 30, g1Blocks: 1, g1Data: 50, g2Blocks: 4, g2Data: 51 },
  { dataCodewords: 290, ecPerBlock: 22, g1Blocks: 6, g1Data: 36, g2Blocks: 2, g2Data: 37 },
  { dataCodewords: 334, ecPerBlock: 22, g1Blocks: 8, g1Data: 37, g2Blocks: 1, g2Data: 38 },
  { dataCodewords: 365, ecPerBlock: 24, g1Blocks: 4, g1Data: 40, g2Blocks: 5, g2Data: 41 },
  { dataCodewords: 415, ecPerBlock: 24, g1Blocks: 5, g1Data: 41, g2Blocks: 5, g2Data: 42 },
  { dataCodewords: 453, ecPerBlock: 28, g1Blocks: 7, g1Data: 45, g2Blocks: 3, g2Data: 46 },
  { dataCodewords: 507, ecPerBlock: 28, g1Blocks: 10, g1Data: 46, g2Blocks: 1, g2Data: 47 },
  { dataCodewords: 563, ecPerBlock: 26, g1Blocks: 9, g1Data: 43, g2Blocks: 4, g2Data: 44 },
  { dataCodewords: 627, ecPerBlock: 26, g1Blocks: 3, g1Data: 44, g2Blocks: 11, g2Data: 45 },
  { dataCodewords: 669, ecPerBlock: 26, g1Blocks: 3, g1Data: 41, g2Blocks: 13, g2Data: 42 },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let value = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = value;
    GF_LOG[value] = i;
    value <<= 1;
    if (value & 0x100) {
      value ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255] ?? 0;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  const logSum = (GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0);
  return GF_EXP[logSum] ?? 0;
}

function buildRsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i] ?? 1;
    for (let j = 0; j < poly.length; j += 1) {
      const coeff = poly[j] ?? 0;
      next[j] = (next[j] ?? 0) ^ coeff;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(coeff, root);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const generator = buildRsGenerator(ecCount);
  const work = new Uint8Array(data.length + ecCount);
  work.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const factor = work[i] ?? 0;
    if (factor === 0) continue;
    for (let j = 0; j < generator.length; j += 1) {
      work[i + j] = (work[i + j] ?? 0) ^ gfMul(generator[j] ?? 0, factor);
    }
  }
  return work.slice(data.length);
}

const UTF8_ECI_ASSIGNMENT = 26;

function selectVersion(
  byteLength: number,
  eccLevel: QrEccLevel,
  includeUtf8Eci: boolean,
): { version: number; spec: EccSpec } {
  const table = eccLevel === "L" ? ECC_SPECS_L : ECC_SPECS_M;
  const eciBits = includeUtf8Eci ? 12 : 0;
  for (let version = 1; version <= 20; version += 1) {
    const spec = table[version];
    if (!spec) continue;
    const countBits = version <= 9 ? 8 : 16;
    const requiredBits = eciBits + 4 + countBits + byteLength * 8;
    if (requiredBits <= spec.dataCodewords * 8) {
      return { version, spec };
    }
  }
  throw new Error(
    `Payload of ${byteLength} bytes exceeds QR Version 20 capacity for ECC level ${eccLevel}.`,
  );
}

function encodeDataCodewords(
  bytes: Uint8Array,
  version: number,
  totalDataCodewords: number,
  includeUtf8Eci: boolean,
): Uint8Array {
  const bitBuffer: number[] = [];
  const pushBits = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i -= 1) {
      bitBuffer.push((value >>> i) & 1);
    }
  };

  if (includeUtf8Eci) {
    // ECI mode indicator (0111) + UTF-8 assignment number (26, 8 bits: 00011010).
    pushBits(0b0111, 4);
    pushBits(UTF8_ECI_ASSIGNMENT, 8);
  }

  // Byte mode indicator (0100) + character count indicator.
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i] ?? 0, 8);
  }

  const maxBits = totalDataCodewords * 8;
  const terminatorLen = Math.min(4, maxBits - bitBuffer.length);
  for (let i = 0; i < terminatorLen; i += 1) {
    bitBuffer.push(0);
  }
  while (bitBuffer.length % 8 !== 0) {
    bitBuffer.push(0);
  }

  const out = new Uint8Array(totalDataCodewords);
  const byteCount = bitBuffer.length / 8;
  for (let i = 0; i < byteCount; i += 1) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) {
      val = (val << 1) | (bitBuffer[i * 8 + b] ?? 0);
    }
    out[i] = val;
  }

  let padToggle = true;
  for (let i = byteCount; i < totalDataCodewords; i += 1) {
    out[i] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }
  return out;
}

function buildCodewordStream(dataCodewords: Uint8Array, spec: EccSpec): Uint8Array {
  const blocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.g1Blocks; i += 1) {
    const block = dataCodewords.slice(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    blocks.push(block);
    ecBlocks.push(computeRsRemainder(block, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i += 1) {
    const block = dataCodewords.slice(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    blocks.push(block);
    ecBlocks.push(computeRsRemainder(block, spec.ecPerBlock));
  }

  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  const totalLen = spec.dataCodewords + (spec.g1Blocks + spec.g2Blocks) * spec.ecPerBlock;
  const result = new Uint8Array(totalLen);
  let writeIdx = 0;

  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of blocks) {
      if (i < block.length) {
        result[writeIdx] = block[i] ?? 0;
        writeIdx += 1;
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      result[writeIdx] = ec[i] ?? 0;
      writeIdx += 1;
    }
  }
  return result;
}

function setFinderPattern(
  modules: Uint8Array,
  reserved: Uint8Array,
  size: number,
  top: number,
  left: number,
): void {
  for (let dr = -1; dr <= 7; dr += 1) {
    const r = top + dr;
    if (r < 0 || r >= size) continue;
    for (let dc = -1; dc <= 7; dc += 1) {
      const c = left + dc;
      if (c < 0 || c >= size) continue;
      const idx = r * size + c;
      reserved[idx] = 1;
      if (dr === -1 || dr === 7 || dc === -1 || dc === 7) {
        modules[idx] = 0;
      } else {
        const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        modules[idx] = isBorder || isCenter ? 1 : 0;
      }
    }
  }
}

function setAlignmentPattern(
  modules: Uint8Array,
  reserved: Uint8Array,
  size: number,
  centerRow: number,
  centerCol: number,
): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const r = centerRow + dr;
      const c = centerCol + dc;
      const idx = r * size + c;
      reserved[idx] = 1;
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      modules[idx] = dist === 2 || dist === 0 ? 1 : 0;
    }
  }
}

function computeFormatInfoBits(eccLevel: QrEccLevel, maskId: number): number {
  const eccBits = eccLevel === "L" ? 0b01 : 0b00;
  const data = (eccBits << 3) | (maskId & 0b111);
  let rem = data << 10;
  const gen = 0x537;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((rem >>> bit) & 1) {
      rem ^= gen << (bit - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionInfoBits(version: number): number {
  let rem = version << 12;
  const gen = 0x1f25;
  for (let bit = 17; bit >= 12; bit -= 1) {
    if ((rem >>> bit) & 1) {
      rem ^= gen << (bit - 12);
    }
  }
  return (version << 12) | rem;
}

function placeFunctionPatterns(
  modules: Uint8Array,
  reserved: Uint8Array,
  version: number,
  size: number,
): void {
  setFinderPattern(modules, reserved, size, 0, 0);
  setFinderPattern(modules, reserved, size, 0, size - 7);
  setFinderPattern(modules, reserved, size, size - 7, 0);

  // Timing patterns along row 6 and col 6.
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0 ? 1 : 0;
    const hIdx = 6 * size + i;
    const vIdx = i * size + 6;
    reserved[hIdx] = 1;
    reserved[vIdx] = 1;
    modules[hIdx] = dark;
    modules[vIdx] = dark;
  }

  // Alignment patterns for Version >= 2.
  const coords = ALIGNMENT_POSITIONS[version] ?? [];
  for (const r of coords) {
    for (const c of coords) {
      const overlapsTopLeft = r <= 8 && c <= 8;
      const overlapsTopRight = r <= 8 && c >= size - 8;
      const overlapsBottomLeft = r >= size - 8 && c <= 8;
      if (overlapsTopLeft || overlapsTopRight || overlapsBottomLeft) {
        continue;
      }
      setAlignmentPattern(modules, reserved, size, r, c);
    }
  }

  // Reserve format info strips + fixed dark module.
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      reserved[8 * size + i] = 1;
      reserved[i * size + 8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8 * size + (size - 1 - i)] = 1;
    if (i < 7) {
      reserved[(size - 1 - i) * size + 8] = 1;
    }
  }
  const darkIdx = (size - 8) * size + 8;
  reserved[darkIdx] = 1;
  modules[darkIdx] = 1;

  // Reserve and populate version info blocks for Version >= 7.
  if (version >= 7) {
    const versionBits = computeVersionInfoBits(version);
    for (let k = 0; k < 18; k += 1) {
      const bit = (versionBits >>> k) & 1;
      const major = Math.floor(k / 3);
      const minor = size - 11 + (k % 3);
      const topRightIdx = major * size + minor;
      const bottomLeftIdx = minor * size + major;
      reserved[topRightIdx] = 1;
      reserved[bottomLeftIdx] = 1;
      modules[topRightIdx] = bit;
      modules[bottomLeftIdx] = bit;
    }
  }
}

function writeFormatInfo(
  modules: Uint8Array,
  size: number,
  eccLevel: QrEccLevel,
  maskId: number,
): void {
  const formatBits = computeFormatInfoBits(eccLevel, maskId);
  const topLeftCoords: readonly (readonly [number, number])[] = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];

  for (let i = 0; i < 15; i += 1) {
    const bit = (formatBits >>> (14 - i)) & 1;
    const tl = topLeftCoords[i];
    if (tl) {
      modules[tl[0] * size + tl[1]] = bit;
    }
    if (i < 7) {
      modules[(size - 1 - i) * size + 8] = bit;
    } else {
      modules[8 * size + (size - 15 + i)] = bit;
    }
  }
}

function placeCodewords(
  modules: Uint8Array,
  reserved: Uint8Array,
  size: number,
  codewords: Uint8Array,
): void {
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  let goingUp = true;

  for (let rightCol = size - 1; rightCol > 0; rightCol -= 2) {
    if (rightCol === 6) {
      rightCol -= 1;
    }
    for (let step = 0; step < size; step += 1) {
      const r = goingUp ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = rightCol - dc;
        const idx = r * size + c;
        if ((reserved[idx] ?? 0) !== 0) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          const byteVal = codewords[bitIndex >>> 3] ?? 0;
          bit = (byteVal >>> (7 - (bitIndex & 7))) & 1;
          bitIndex += 1;
        }
        modules[idx] = bit;
      }
    }
    goingUp = !goingUp;
  }
}

function shouldFlipMask(maskId: number, row: number, col: number): boolean {
  switch (maskId) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function countLinePenalty(modules: Uint8Array, size: number, horizontal: boolean): number {
  let penalty = 0;
  for (let outer = 0; outer < size; outer += 1) {
    let runColor = -1;
    let runLen = 0;
    let finderHistory = 0;

    for (let inner = 0; inner < size; inner += 1) {
      const idx = horizontal ? outer * size + inner : inner * size + outer;
      const bit = modules[idx] ?? 0;

      // N1: 5+ consecutive same-color modules.
      if (bit === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) {
          penalty += 3 + (runLen - 5);
        }
        runColor = bit;
        runLen = 1;
      }

      // N3: 1:1:3:1:1 ratio preceded or followed by 4 light modules.
      finderHistory = ((finderHistory << 1) | bit) & 0x7ff;
      if (inner >= 10 && (finderHistory === 0b10111010000 || finderHistory === 0b00001011101)) {
        penalty += 40;
      }
    }
    if (runLen >= 5) {
      penalty += 3 + (runLen - 5);
    }
  }
  return penalty;
}

function evaluatePenalty(modules: Uint8Array, size: number): number {
  let penalty = countLinePenalty(modules, size, true) + countLinePenalty(modules, size, false);

  // N2: 2x2 same-color blocks.
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r * size + c] ?? 0;
      if (
        (modules[r * size + c + 1] ?? 0) === v &&
        (modules[(r + 1) * size + c] ?? 0) === v &&
        (modules[(r + 1) * size + c + 1] ?? 0) === v
      ) {
        penalty += 3;
      }
    }
  }

  // N4: Dark module proportion deviation from 50%.
  let darkCount = 0;
  for (let i = 0; i < modules.length; i += 1) {
    darkCount += modules[i] ?? 0;
  }
  const percent = (darkCount * 100) / (size * size);
  const prevMultiple = Math.floor(percent / 5) * 5;
  const nextMultiple = prevMultiple + 5;
  const dev = Math.min(Math.abs(prevMultiple - 50), Math.abs(nextMultiple - 50)) / 5;
  return penalty + dev * 10;
}

function applyMaskAndFormat(
  baseModules: Uint8Array,
  reserved: Uint8Array,
  size: number,
  eccLevel: QrEccLevel,
  maskId: number,
): Uint8Array {
  const masked = new Uint8Array(baseModules);
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const idx = r * size + c;
      if ((reserved[idx] ?? 0) === 0 && shouldFlipMask(maskId, r, c)) {
        masked[idx] = (masked[idx] ?? 0) ^ 1;
      }
    }
  }
  writeFormatInfo(masked, size, eccLevel, maskId);
  return masked;
}

/**
 * Encodes a UTF-8 string into a QR Code boolean matrix (Versions 1..20, ECC L/M).
 */
export function encodeQrMatrix(text: string, options?: EncodeQrOptions): QrMatrix {
  const eccLevel: QrEccLevel = options?.eccLevel ?? "M";
  const bytes = new TextEncoder().encode(text);
  const includeUtf8Eci = bytes.some((b) => b >= 0x80);
  const { version, spec } = selectVersion(bytes.length, eccLevel, includeUtf8Eci);
  const size = 17 + 4 * version;

  const dataCodewords = encodeDataCodewords(bytes, version, spec.dataCodewords, includeUtf8Eci);
  const codewords = buildCodewordStream(dataCodewords, spec);

  const baseModules = new Uint8Array(size * size);
  const reserved = new Uint8Array(size * size);
  placeFunctionPatterns(baseModules, reserved, version, size);
  placeCodewords(baseModules, reserved, size, codewords);

  let bestMask: Uint8Array | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let maskId = 0; maskId < 8; maskId += 1) {
    const candidate = applyMaskAndFormat(baseModules, reserved, size, eccLevel, maskId);
    const penalty = evaluatePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = candidate;
    }
  }

  const finalModules = bestMask ?? applyMaskAndFormat(baseModules, reserved, size, eccLevel, 0);
  const rows: boolean[][] = [];
  for (let r = 0; r < size; r += 1) {
    const row: boolean[] = [];
    for (let c = 0; c < size; c += 1) {
      row.push((finalModules[r * size + c] ?? 0) === 1);
    }
    rows.push(row);
  }

  return {
    version,
    moduleCount: size,
    eccLevel,
    modules: rows,
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Renders a UTF-8 string into a crisp SVG QR code, returning both JSX-friendly path data
 * and full SVG / data-URI representations.
 */
export function renderQrSvg(text: string, options?: RenderQrSvgOptions): RenderedQrSvg {
  const matrix = encodeQrMatrix(text, options);
  const margin = Math.max(0, Math.floor(options?.margin ?? 4));
  const darkColor = options?.darkColor ?? "#000000";
  const lightColor = options?.lightColor ?? "#ffffff";
  const totalSize = matrix.moduleCount + margin * 2;
  const viewBox = `0 0 ${totalSize} ${totalSize}`;

  const pathSegments: string[] = [];
  for (let r = 0; r < matrix.moduleCount; r += 1) {
    const row = matrix.modules[r];
    if (!row) continue;
    let c = 0;
    while (c < matrix.moduleCount) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < matrix.moduleCount && row[c]) {
        c += 1;
      }
      const runLen = c - start;
      pathSegments.push(`M${start + margin} ${r + margin}h${runLen}v1h-${runLen}z`);
    }
  }

  const pathD = pathSegments.join("");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" shape-rendering="crispEdges" role="img" aria-label="QR Code">` +
    `<rect width="${totalSize}" height="${totalSize}" fill="${escapeXmlAttr(lightColor)}"/>` +
    `<path d="${pathD}" fill="${escapeXmlAttr(darkColor)}"/>` +
    `</svg>`;
  const svgDataUri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;

  return {
    version: matrix.version,
    eccLevel: matrix.eccLevel,
    moduleCount: matrix.moduleCount,
    totalSize,
    viewBox,
    pathD,
    svg,
    svgDataUri,
  };
}
