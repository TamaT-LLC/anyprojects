const MAX_SVG_PREVIEW_BYTES = 256 * 1024;
const ENCODE_CHUNK_SIZE = 0x8000;

/**
 * Checks whether a UTF-8 string looks like a standalone SVG document.
 */
export function isRenderableSvg(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) {
    return false;
  }
  const head = trimmed.slice(0, 512).toLowerCase();
  return (
    head.startsWith("<svg") || (head.startsWith("<?xml") && trimmed.toLowerCase().includes("<svg"))
  );
}

/**
 * Encodes an SVG document to a `data:image/svg+xml;base64,...` URL suitable solely
 * for `<img referrerpolicy="no-referrer" />` rendering (where browsers block scripts
 * and external subresources). Returns `null` if invalid or larger than 256 KiB.
 */
export function encodeSvgDataUrl(text: string): string | null {
  if (!isRenderableSvg(text)) {
    return null;
  }
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SVG_PREVIEW_BYTES) {
    return null;
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += ENCODE_CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + ENCODE_CHUNK_SIZE));
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}
