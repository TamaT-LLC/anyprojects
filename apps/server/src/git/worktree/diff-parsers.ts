import type { DiffFileStatus } from "./types.js";

export const TRUNCATION_MARKER = "\n... (diff truncated)";

interface ParsedNameStatusEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: DiffFileStatus;
}

export interface ParsedNumstatEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

export function parseNameStatusZ(raw: string): ParsedNameStatusEntry[] {
  if (raw.length === 0) {
    return [];
  }
  const tokens = raw.split("\0");
  const entries: ParsedNameStatusEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const code = tokens[i];
    if (!code) {
      i += 1;
      continue;
    }
    const kind = code[0];
    if (kind === "R" || kind === "C") {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({
          path: newPath,
          oldPath,
          status: kind === "R" ? "renamed" : "added",
        });
      }
      continue;
    }

    const filePath = tokens[i + 1];
    i += 2;
    if (filePath === undefined) {
      continue;
    }
    let status: DiffFileStatus = "modified";
    if (kind === "A") {
      status = "added";
    } else if (kind === "D") {
      status = "deleted";
    }
    entries.push({ path: filePath, status });
  }

  return entries;
}

export interface ParsedRawDiffEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly oldBlobOid: string | null;
  readonly newBlobOid: string | null;
}

function normalizeBlobOid(mode: string, oid: string): string | null {
  if (!mode || mode === "000000" || mode === "160000" || mode === "120000") {
    return null;
  }
  const trimmed = oid.trim().toLowerCase();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(trimmed) || /^0+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function parseRawDiffZ(raw: string): ParsedRawDiffEntry[] {
  if (raw.length === 0) {
    return [];
  }
  const tokens = raw.split("\0");
  const entries: ParsedRawDiffEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const header = tokens[i];
    if (!header) {
      i += 1;
      continue;
    }
    const cleanHeader = header.startsWith(":") ? header.slice(1) : header;
    const parts = cleanHeader.trim().split(/\s+/);
    if (parts.length < 5) {
      i += 1;
      continue;
    }
    const oldMode = parts[0] ?? "";
    const newMode = parts[1] ?? "";
    const oldOidRaw = parts[2] ?? "";
    const newOidRaw = parts[3] ?? "";
    const status = parts[4] ?? "";
    const kind = status[0];
    const oldBlobOid = normalizeBlobOid(oldMode, oldOidRaw);
    const newBlobOid = normalizeBlobOid(newMode, newOidRaw);

    if (kind === "R" || kind === "C") {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({ path: newPath, oldPath, oldBlobOid, newBlobOid });
      }
      continue;
    }

    const filePath = tokens[i + 1];
    i += 2;
    if (filePath !== undefined) {
      entries.push({ path: filePath, oldBlobOid, newBlobOid });
    }
  }

  return entries;
}

export function parseNumstatZ(raw: string): ParsedNumstatEntry[] {
  if (raw.length === 0) {
    return [];
  }
  const tokens = raw.split("\0");
  const entries: ParsedNumstatEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) {
      i += 1;
      continue;
    }
    const firstTab = token.indexOf("\t");
    if (firstTab === -1) {
      i += 1;
      continue;
    }
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) {
      i += 1;
      continue;
    }

    const addStr = token.slice(0, firstTab);
    const delStr = token.slice(firstTab + 1, secondTab);
    const rest = token.slice(secondTab + 1);
    const binary = addStr === "-" && delStr === "-";
    const additions = binary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delStr, 10) || 0;

    if (rest === "") {
      // Rename entry: "<add>\t<del>\t\0<oldPath>\0<newPath>\0"
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 3;
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({
          path: newPath,
          oldPath,
          additions,
          deletions,
          binary,
        });
      }
      continue;
    }

    i += 1;
    entries.push({
      path: rest,
      additions,
      deletions,
      binary,
    });
  }

  return entries;
}

export function splitUnifiedDiffSections(rawPatch: string): string[] {
  if (rawPatch.length === 0) {
    return [];
  }
  const marker = "\ndiff --git ";
  let start: number;
  if (rawPatch.startsWith("diff --git ")) {
    start = 0;
  } else {
    const firstIdx = rawPatch.indexOf(marker);
    if (firstIdx === -1) {
      return [];
    }
    start = firstIdx + 1;
  }
  const sections: string[] = [];
  let nextIdx = rawPatch.indexOf(marker, start + 11);
  while (nextIdx !== -1) {
    sections.push(rawPatch.slice(start, nextIdx));
    start = nextIdx + 1;
    nextIdx = rawPatch.indexOf(marker, start + 11);
  }
  sections.push(rawPatch.slice(start));
  return sections;
}

export function extractPatchTargetPaths(section: string): { path?: string; oldPath?: string } {
  let oldPath: string | undefined;
  let newPath: string | undefined;

  let pos = 0;
  while (pos <= section.length) {
    const nl = section.indexOf("\n", pos);
    const line = nl === -1 ? section.slice(pos) : section.slice(pos, nl);
    if (line.startsWith("@@")) {
      break;
    }
    if (line.startsWith("rename from ")) {
      oldPath = line.slice("rename from ".length);
    } else if (line.startsWith("rename to ")) {
      newPath = line.slice("rename to ".length);
    } else if (line.startsWith("+++ b/")) {
      newPath = line.slice("+++ b/".length);
    } else if (line.startsWith("--- a/") && oldPath === undefined) {
      oldPath = line.slice("--- a/".length);
    }
    if (nl === -1) {
      break;
    }
    pos = nl + 1;
  }

  const out: { path?: string; oldPath?: string } = {};
  if (newPath !== undefined) {
    out.path = newPath;
  } else if (oldPath !== undefined) {
    out.path = oldPath;
  }
  if (oldPath !== undefined) {
    out.oldPath = oldPath;
  }
  return out;
}

export function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return input;
  }
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  if (budget === 0) {
    return TRUNCATION_MARKER.trimStart();
  }
  const buf = Buffer.from(input, "utf8");
  let sliceEnd = budget;
  // Walk back past UTF-8 continuation bytes (0b10xxxxxx) to avoid splitting a codepoint
  while (sliceEnd > 0 && ((buf[sliceEnd] ?? 0) & 0xc0) === 0x80) {
    sliceEnd -= 1;
  }
  const partial = buf.subarray(0, sliceEnd).toString("utf8");
  const lastNewline = partial.lastIndexOf("\n");
  const cleanCut = lastNewline > 0 ? partial.slice(0, lastNewline) : partial;
  return `${cleanCut}${TRUNCATION_MARKER}`;
}
