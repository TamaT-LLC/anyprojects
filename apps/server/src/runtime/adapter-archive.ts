import { createReadStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

const limit = 768 * 1024 * 1024;
function field(block: Buffer, start: number, length: number) {
  const bytes = block.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return bytes.toString("utf8", 0, end < 0 ? length : end);
}
function octal(value: string) {
  if (!/^[0-7]+$/.test(value.trim())) throw new Error("Invalid tar number");
  return Number.parseInt(value, 8);
}
function safeParts(name: string) {
  const parts = name.replace(/\/$/, "").split("/");
  if (
    parts.shift() !== "package" ||
    parts.some(
      (p) =>
        !/^[a-zA-Z0-9_.@+-]+$/.test(p) ||
        p.endsWith(".") ||
        /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p),
    )
  )
    throw new Error("Unsafe tar path");
  return parts;
}
function paxPath(data: Buffer) {
  let path: string | undefined;
  while (data.length) {
    const size = Number(data.toString("ascii", 0, data.indexOf(32)));
    if (!Number.isSafeInteger(size) || size < 5 || size > data.length || data[size - 1] !== 10)
      throw new Error("Invalid PAX record");
    const record = data.toString("utf8", 0, size - 1);
    if (record.startsWith(`${size} path=`) && path === undefined) {
      path = record.slice(String(size).length + 6);
      safeParts(path);
    } else if (!/^\d+ (?:mtime|ctime|atime|uid|gid|uname|gname)=/.test(record))
      throw new Error("Unsupported PAX attribute");
    data = data.subarray(size);
  }
  return path;
}

// 読み取り単位はヘッダか最大64KiB。展開後の実測量とヘッダの宣言量を両方制限する。
export async function extractAdapter(path: string, dest: string, signal?: AbortSignal) {
  await pipeline(
    createReadStream(path),
    createGunzip(),
    async (chunks: AsyncIterable<Buffer>) => {
      const stream = chunks[Symbol.asyncIterator]();
      let rest: Buffer = Buffer.alloc(0);
      let total = 0;
      async function read(length: number) {
        const buf = Buffer.allocUnsafe(length);
        for (let pos = 0; pos < length; ) {
          if (!rest.length) {
            const next = await stream.next();
            if (next.done) throw new Error("Truncated tar");
            rest = next.value;
            total += rest.length;
            if (total > limit) throw new Error("Tar too large");
          }
          const count = rest.copy(buf, pos, 0, length - pos);
          pos += count;
          rest = rest.subarray(count);
        }
        return buf;
      }
      let pax: string | undefined;
      for (let i = 0; i < 4096; i++) {
        const header = await read(512);
        if (header.every((n) => n === 0)) {
          if (pax || (await read(512)).some(Boolean) || rest.some(Boolean))
            throw new Error("Invalid tar end");
          for (;;) {
            const next = await stream.next();
            if (next.done) return;
            total += next.value.length;
            if (total > limit || next.value.some(Boolean)) throw new Error("Invalid tar tail");
          }
        }
        const sum = octal(field(header, 148, 8));
        header.fill(32, 148, 156);
        if (header.reduce((s, n) => s + n, 0) !== sum || field(header, 257, 5) !== "ustar")
          throw new Error("Invalid tar header");
        const size = octal(field(header, 124, 12));
        if (size > limit) throw new Error("Tar too large");
        const type = header[156];
        const padding = (512 - (size % 512)) % 512;
        const prefix = field(header, 345, 155);
        const name = (prefix ? `${prefix}/` : "") + field(header, 0, 100);
        if (type === 120) {
          if (
            pax ||
            size > 16384 ||
            name.startsWith("/") ||
            name.split("/").includes("..") ||
            name.includes("\\")
          )
            throw new Error("Invalid PAX header");
          pax = paxPath(await read(size));
        } else {
          const parts = safeParts(name);
          const out = join(dest, ...(pax ? safeParts(pax) : parts));
          pax = undefined;
          if (type === 53 && size === 0) await mkdir(out, { recursive: true, mode: 0o700 });
          else if ((type === 48 || type === 0) && out !== dest) {
            await mkdir(dirname(out), { recursive: true, mode: 0o700 });
            const file = await open(
              out,
              "wx",
              octal(field(header, 100, 8)) & 0o111 ? 0o755 : 0o600,
            );
            try {
              for (let left = size; left > 0; ) {
                const chunk = await read(Math.min(left, 65536));
                await file.writeFile(chunk);
                left -= chunk.length;
              }
            } finally {
              await file.close();
            }
          } else throw new Error("Unsupported tar entry");
        }
        await read(padding);
      }
      throw new Error("Too many tar entries");
    },
    { signal },
  );
}
