import type { FileHandle } from "node:fs/promises";
import { extname } from "node:path";
import {
  classifyMediaMimeType,
  MAX_IMAGE_PIXELS,
  type MediaKind,
  maxBytesForMediaKind,
} from "@anyprojects/contracts";

export interface MagicMimeMatch {
  readonly mimeType: string;
  readonly kind: MediaKind;
  readonly maxBytes: number;
}

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

const EXTENSION_ALLOWED_MIMES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".webp": ["image/webp"],
  ".gif": ["image/gif"],
  ".avif": ["image/avif"],
  ".mp4": ["video/mp4"],
  ".m4v": ["video/mp4"],
  ".mov": ["video/quicktime", "video/mp4"],
  ".webm": ["video/webm"],
  ".mp3": ["audio/mpeg"],
  ".wav": ["audio/wav"],
  ".flac": ["audio/flac"],
  ".ogg": ["audio/ogg"],
  ".oga": ["audio/ogg"],
  ".opus": ["audio/ogg"],
  ".m4a": ["audio/mp4"],
  ".aac": ["audio/aac"],
  ".aif": ["audio/aiff"],
  ".aiff": ["audio/aiff"],
  ".aifc": ["audio/aiff"],
  ".weba": ["audio/webm"],
});

const AVIF_BRANDS = new Set(["avif", "avis"]);
const QUICKTIME_BRANDS = new Set(["qt  "]);
const AUDIO_MP4_BRANDS = new Set(["M4A ", "M4B ", "M4P "]);
const ISO_MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "hvc1",
  "hev1",
  "M4V ",
  "dash",
  "f4v ",
  "msnv",
]);

function matchesAsciiAt(buf: Buffer, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > buf.length) {
    return false;
  }
  return buf.toString("ascii", offset, offset + text.length) === text;
}

function looksLikeSvgOrHtml(buf: Buffer): boolean {
  const sample = buf
    .subarray(0, Math.min(buf.length, 1024))
    .toString("utf8")
    .trimStart()
    .toLowerCase();
  return (
    sample.startsWith("<svg") ||
    (sample.startsWith("<?xml") && sample.includes("<svg")) ||
    sample.startsWith("<!doctype html") ||
    sample.startsWith("<html")
  );
}

function detectFtypMime(buf: Buffer, ext: string): string | null {
  if (buf.length < 16 || !matchesAsciiAt(buf, 4, "ftyp")) {
    return null;
  }
  const boxSize = buf.readUInt32BE(0);
  if (boxSize !== 0 && boxSize < 16) {
    return null;
  }
  const majorBrand = buf.toString("ascii", 8, 12);
  const limit = boxSize === 0 ? buf.length : Math.min(boxSize, buf.length);
  const compatBrands: string[] = [];
  for (let off = 16; off + 4 <= limit; off += 4) {
    compatBrands.push(buf.toString("ascii", off, off + 4));
  }

  if (AVIF_BRANDS.has(majorBrand) || compatBrands.some((b) => AVIF_BRANDS.has(b))) {
    return "image/avif";
  }
  if (QUICKTIME_BRANDS.has(majorBrand)) {
    return "video/quicktime";
  }
  if (AUDIO_MP4_BRANDS.has(majorBrand)) {
    return "audio/mp4";
  }
  if (
    ext === ".m4a" &&
    (ISO_MP4_BRANDS.has(majorBrand) || compatBrands.some((b) => AUDIO_MP4_BRANDS.has(b)))
  ) {
    return "audio/mp4";
  }
  if (ext === ".mov" && compatBrands.some((b) => QUICKTIME_BRANDS.has(b))) {
    return "video/quicktime";
  }
  if (compatBrands.some((b) => AUDIO_MP4_BRANDS.has(b)) && !compatBrands.includes("mp41")) {
    return "audio/mp4";
  }
  if (ISO_MP4_BRANDS.has(majorBrand) || compatBrands.some((b) => ISO_MP4_BRANDS.has(b))) {
    return "video/mp4";
  }
  return null;
}

function isWebmEbmlHeader(buf: Buffer): boolean {
  if (buf.length < 12) {
    return false;
  }
  // EBML ID: 1A 45 DF A3
  if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
    return false;
  }
  // Scan inside the leading EBML header for DocType element (0x42 0x82) followed by VINT len & "webm".
  const scanLimit = Math.min(buf.length, 256);
  for (let i = 4; i + 7 <= scanLimit; i += 1) {
    if (buf[i] === 0x42 && buf[i + 1] === 0x82) {
      const vint = buf[i + 2] ?? 0;
      // Single-byte VINT length in 0x81..0xFE -> length = vint & 0x7f
      if ((vint & 0x80) !== 0) {
        const len = vint & 0x7f;
        const start = i + 3;
        if (len >= 4 && start + len <= buf.length) {
          const docType = buf.toString("ascii", start, start + len).replace(/\0+$/, "");
          if (docType === "webm") {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function isMp3Header(buf: Buffer): boolean {
  if (buf.length < 4) {
    return false;
  }
  // ID3v2 tag header: "ID3" + major/rev < 0xff + flags + 4 synchsafe bytes (< 0x80)
  if (
    buf.length >= 10 &&
    buf[0] === 0x49 &&
    buf[1] === 0x44 &&
    buf[2] === 0x33 &&
    (buf[3] ?? 0xff) < 0xff &&
    (buf[4] ?? 0xff) < 0xff &&
    ((buf[6] ?? 0x80) & 0x80) === 0 &&
    ((buf[7] ?? 0x80) & 0x80) === 0 &&
    ((buf[8] ?? 0x80) & 0x80) === 0 &&
    ((buf[9] ?? 0x80) & 0x80) === 0
  ) {
    return true;
  }
  // Raw MPEG-1/2/2.5 Audio Layer I/II/III frame sync (11 set bits: 0xFF 0xE0)
  const b0 = buf[0] ?? 0;
  const b1 = buf[1] ?? 0;
  const b2 = buf[2] ?? 0;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
    return false;
  }
  const version = (b1 >> 3) & 0x03; // 1 = reserved
  const layer = (b1 >> 1) & 0x03; // 0 = reserved/ADTS; 1 = Layer III, 2 = Layer II, 3 = Layer I
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  return version !== 1 && layer !== 0 && bitrateIdx !== 0x0f && sampleRateIdx !== 0x03;
}

function isAacHeader(buf: Buffer): boolean {
  if (buf.length >= 4 && matchesAsciiAt(buf, 0, "ADIF")) {
    return true;
  }
  if (buf.length < 7) {
    return false;
  }
  const b0 = buf[0] ?? 0;
  const b1 = buf[1] ?? 0;
  const b2 = buf[2] ?? 0;
  if (b0 !== 0xff || (b1 & 0xf6) !== 0xf0) {
    return false;
  }
  const sampleRateIdx = (b2 >> 2) & 0x0f;
  if (sampleRateIdx >= 13) {
    return false;
  }
  const frameLength =
    (((buf[3] ?? 0) & 0x03) << 11) | ((buf[4] ?? 0) << 3) | (((buf[5] ?? 0) >> 5) & 0x07);
  return frameLength >= 7;
}

/**
 * Inspects leading magic bytes (without relying on OS `file` or trusting extensions alone)
 * and verifies that the detected MIME type is allowed in v1 and matches the path extension.
 */
export function detectVerifiedMediaMime(header: Buffer, filePath?: string): MagicMimeMatch | null {
  const ext = filePath ? extname(filePath).toLowerCase() : "";
  if (ext === ".svg" || ext === ".svgz" || looksLikeSvgOrHtml(header)) {
    return null;
  }

  let detected: string | null = null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    detected = "image/png";
  } else if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    detected = "image/jpeg";
  } else if (
    header.length >= 6 &&
    (matchesAsciiAt(header, 0, "GIF87a") || matchesAsciiAt(header, 0, "GIF89a"))
  ) {
    detected = "image/gif";
  } else if (
    header.length >= 12 &&
    matchesAsciiAt(header, 0, "RIFF") &&
    matchesAsciiAt(header, 8, "WEBP")
  ) {
    detected = "image/webp";
  } else if (
    header.length >= 12 &&
    (matchesAsciiAt(header, 0, "RIFF") || matchesAsciiAt(header, 0, "RF64")) &&
    matchesAsciiAt(header, 8, "WAVE")
  ) {
    detected = "audio/wav";
  } else if (
    header.length >= 12 &&
    matchesAsciiAt(header, 0, "FORM") &&
    (matchesAsciiAt(header, 8, "AIFF") || matchesAsciiAt(header, 8, "AIFC"))
  ) {
    detected = "audio/aiff";
  } else if (header.length >= 4 && matchesAsciiAt(header, 0, "fLaC")) {
    detected = "audio/flac";
  } else if (header.length >= 5 && matchesAsciiAt(header, 0, "OggS") && header[4] === 0x00) {
    detected = "audio/ogg";
  } else if (isWebmEbmlHeader(header)) {
    detected = ext === ".weba" ? "audio/webm" : "video/webm";
  } else {
    const ftypMime = detectFtypMime(header, ext);
    if (ftypMime !== null) {
      detected = ftypMime;
    } else if (isMp3Header(header)) {
      detected = "audio/mpeg";
    } else if (isAacHeader(header)) {
      detected = "audio/aac";
    }
  }

  if (!detected) {
    return null;
  }

  const kind = classifyMediaMimeType(detected);
  if (!kind) {
    return null;
  }

  if (filePath !== undefined) {
    const allowedForExt = EXTENSION_ALLOWED_MIMES[ext];
    if (!allowedForExt?.includes(detected)) {
      return null;
    }
  }

  return {
    mimeType: detected,
    kind,
    maxBytes: maxBytesForMediaKind(kind),
  };
}

/** Checks specifically whether a buffer begins with an ISO BMFF `ftyp` box (e.g. MP4 output check). */
export function hasFtypMagic(header: Buffer): boolean {
  return (
    header.length >= 12 &&
    matchesAsciiAt(header, 4, "ftyp") &&
    (header.readUInt32BE(0) === 0 || header.readUInt32BE(0) >= 12)
  );
}

function parsePngDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 24 || !matchesAsciiAt(buf, 12, "IHDR")) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseGifDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 10) {
    return null;
  }
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseWebpDimensions(buf: Buffer): ImageDimensions | null {
  if (buf.length < 30 || !matchesAsciiAt(buf, 8, "WEBP")) {
    return null;
  }
  const chunkType = buf.toString("ascii", 12, 16);
  if (chunkType === "VP8 ") {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) {
      return null;
    }
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunkType === "VP8L") {
    if (buf[20] !== 0x2f) {
      return null;
    }
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunkType === "VP8X") {
    const w0 = buf[24] ?? 0;
    const w1 = buf[25] ?? 0;
    const w2 = buf[26] ?? 0;
    const h0 = buf[27] ?? 0;
    const h1 = buf[28] ?? 0;
    const h2 = buf[29] ?? 0;
    const width = (w0 | (w1 << 8) | (w2 << 16)) + 1;
    const height = (h0 | (h1 << 8) | (h2 << 16)) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function isJpegSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

async function readExactFromHandle(
  handle: FileHandle | null,
  offset: number,
  length: number,
): Promise<Buffer> {
  if (!handle) throw new Error("画像バッファの範囲外です");
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buf, filled, length - filled, offset + filled);
    if (bytesRead === 0) {
      return buf.subarray(0, filled);
    }
    filled += bytesRead;
  }
  return buf;
}

async function parseJpegDimensionsFromHandle(
  handle: FileHandle | null,
  fileSize: number,
  headBuf: Buffer,
): Promise<ImageDimensions | null> {
  let pos = 2;
  const maxScan = Math.min(fileSize, 4 * 1024 * 1024);

  const readAt = async (offset: number, len: number): Promise<Buffer | null> => {
    if (offset + len <= headBuf.length) {
      return headBuf.subarray(offset, offset + len);
    }
    if (offset + len > fileSize) {
      return null;
    }
    const chunk = await readExactFromHandle(handle, offset, len);
    return chunk.length === len ? chunk : null;
  };

  while (pos + 2 <= maxScan) {
    const markerBytes = await readAt(pos, 2);
    if (!markerBytes) {
      return null;
    }
    if (markerBytes[0] !== 0xff) {
      pos += 1;
      continue;
    }
    // Skip 0xFF padding bytes
    let markerPos = pos + 1;
    while (markerPos < maxScan) {
      const next = await readAt(markerPos, 1);
      if (!next) {
        return null;
      }
      if (next[0] !== 0xff) {
        const marker = next[0] ?? 0;
        if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
          // Standalone / restart / EOI marker (or SOS 0xDA ends header scan)
          if (marker === 0xd9 || marker === 0xda) {
            return null;
          }
          pos = markerPos + 1;
          break;
        }
        const segLenBuf = await readAt(markerPos + 1, 2);
        if (!segLenBuf) {
          return null;
        }
        const segLen = segLenBuf.readUInt16BE(0);
        if (segLen < 2) {
          return null;
        }
        if (isJpegSofMarker(marker)) {
          const sofData = await readAt(markerPos + 1, 7);
          if (!sofData || sofData.length < 7) {
            return null;
          }
          const height = sofData.readUInt16BE(3);
          const width = sofData.readUInt16BE(5);
          return width > 0 && height > 0 ? { width, height } : null;
        }
        pos = markerPos + 1 + segLen;
        break;
      }
      markerPos += 1;
    }
  }
  return null;
}

function findIspeDimensionsInMetaBox(
  buf: Buffer,
  start: number,
  end: number,
): ImageDimensions | null {
  let off = start;
  while (off + 8 <= end) {
    const size = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const boxEnd = size === 0 ? end : off + size;
    if (size !== 0 && (size < 8 || boxEnd > end)) {
      break;
    }
    if (type === "iprp" || type === "ipco") {
      const inner = findIspeDimensionsInMetaBox(buf, off + 8, boxEnd);
      if (inner) {
        return inner;
      }
    } else if (type === "ispe" && off + 20 <= boxEnd) {
      const width = buf.readUInt32BE(off + 12);
      const height = buf.readUInt32BE(off + 16);
      if (width > 0 && height > 0) {
        return { width, height };
      }
    }
    if (size === 0) {
      break;
    }
    off = boxEnd;
  }
  return null;
}

async function parseAvifDimensionsFromHandle(
  handle: FileHandle | null,
  fileSize: number,
  headBuf: Buffer,
): Promise<ImageDimensions | null> {
  const MAX_META_BYTES = 512 * 1024;
  let offset = 0;

  const readAt = async (pos: number, len: number): Promise<Buffer | null> => {
    if (pos + len <= headBuf.length) {
      return headBuf.subarray(pos, pos + len);
    }
    if (pos + len > fileSize) {
      return null;
    }
    const chunk = await readExactFromHandle(handle, pos, len);
    return chunk.length === len ? chunk : null;
  };

  while (offset + 8 <= fileSize) {
    const hdr = await readAt(offset, 8);
    if (!hdr) {
      return null;
    }
    const size32 = hdr.readUInt32BE(0);
    const type = hdr.toString("ascii", 4, 8);
    let headerLen = 8;
    let boxSize = size32;
    if (size32 === 1) {
      const extHdr = await readAt(offset + 8, 8);
      if (!extHdr) {
        return null;
      }
      const bigSize = Number(extHdr.readBigUInt64BE(0));
      if (!Number.isSafeInteger(bigSize) || bigSize < 16) {
        return null;
      }
      boxSize = bigSize;
      headerLen = 16;
    } else if (size32 === 0) {
      boxSize = fileSize - offset;
    } else if (size32 < 8) {
      return null;
    }

    if (type === "meta") {
      // FullBox: 4 bytes version+flags after box header
      const readLen = Math.min(boxSize - headerLen, MAX_META_BYTES);
      if (readLen <= 4) {
        return null;
      }
      const metaPayload = await readAt(offset + headerLen, readLen);
      if (!metaPayload) {
        return null;
      }
      return findIspeDimensionsInMetaBox(metaPayload, 4, metaPayload.length);
    }

    offset += boxSize;
  }
  return null;
}

/**
 * Extracts image width & height exclusively from the already-opened `FileHandle`
 * (never re-opening by path) and validates pixel count against `MAX_IMAGE_PIXELS` (64 MP).
 */
export function extractImageDimensionsFromHandle(
  handle: FileHandle,
  fileSize: number,
  mimeType: string,
  headBuf: Buffer,
) {
  return extractImageDimensions(handle, fileSize, mimeType, headBuf);
}

export function extractImageDimensionsFromBuffer(bytes: Buffer, mimeType: string) {
  return extractImageDimensions(null, bytes.length, mimeType, bytes);
}

async function extractImageDimensions(
  handle: FileHandle | null,
  fileSize: number,
  mimeType: string,
  headBuf: Buffer,
): Promise<
  | { readonly ok: true; readonly dimensions: ImageDimensions | null }
  | { readonly ok: false; readonly reason: string }
> {
  let dims: ImageDimensions | null = null;
  switch (mimeType) {
    case "image/png":
      dims = parsePngDimensions(headBuf);
      break;
    case "image/gif":
      dims = parseGifDimensions(headBuf);
      break;
    case "image/webp":
      dims = parseWebpDimensions(headBuf);
      break;
    case "image/jpeg":
      dims = await parseJpegDimensionsFromHandle(handle, fileSize, headBuf);
      break;
    case "image/avif":
      dims = await parseAvifDimensionsFromHandle(handle, fileSize, headBuf);
      break;
    default:
      return { ok: true, dimensions: null };
  }

  if (dims !== null && dims.width * dims.height > MAX_IMAGE_PIXELS) {
    return {
      ok: false,
      reason: `Image pixel count ${dims.width}x${dims.height} (${dims.width * dims.height}) exceeds MAX_IMAGE_PIXELS (${MAX_IMAGE_PIXELS})`,
    };
  }
  return { ok: true, dimensions: dims };
}
