import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { cleanToolOutput, hasQuotedSecret, unclosedSecretQuote } from "@anyprojects/contracts";

const MASK = "[REDACTED]";
const HEAD = 4096;
const TAIL = 12288;
const LINE_LIMIT = 65536;

// このバッファには伏せ字処理が済んだ行だけを入れる。
class Summary {
  private readonly head = Buffer.alloc(HEAD);
  private readonly tail = Buffer.alloc(TAIL);
  private size = 0;
  private next = 0;

  append(text: string) {
    const bytes = Buffer.from(text);
    const offset = this.size < HEAD ? bytes.copy(this.head, this.size) : 0;
    this.size += bytes.length;
    if (bytes.length - offset >= TAIL) {
      bytes.copy(this.tail, 0, bytes.length - TAIL);
      this.next = 0;
    } else {
      const copied = bytes.copy(this.tail, this.next, offset);
      if (copied < bytes.length - offset) bytes.copy(this.tail, 0, offset + copied);
      this.next = (this.next + bytes.length - offset) % TAIL;
    }
  }

  result() {
    if (this.size <= HEAD + TAIL)
      return Buffer.concat([this.head, this.tail], this.size).toString().trim();
    const last = Buffer.concat([this.tail.subarray(this.next), this.tail.subarray(0, this.next)]);
    return [this.head.toString(), last.toString()].join("\n…\n").trim();
  }
}

function normalize(text: string) {
  return stripVTControlCharacters(text.replaceAll("\r", "\n")).replace(/\p{Cc}/gu, (c) =>
    c === "\t" ? " " : c === "\n" ? c : "",
  );
}

// 行をまたぐ鍵本文と、チャンクをまたぐ行の文脈を保持する。
// 長大な行では同じ英数字列の内部だけを圧縮し、識別子や区切りを失い得る場合は行ごと伏せる。
export async function readOutput(stream: Readable, privateDir: string) {
  const summary = new Summary();
  let line = "";
  let discarded = false;
  let redactAfterLine = false;
  let redactRest = false;
  let keyLabel: string | undefined;
  let quote: "'" | '"' | undefined;

  // 破棄行で秘密の境界が不明になったら、後続行での推測を避け EOF まで伏せる。
  function trackDiscarded(text: string) {
    if (quote || keyLabel || text.includes("-----BEGIN") || hasQuotedSecret(text)) {
      redactAfterLine = true;
    }
  }

  function append(chunk: string) {
    if (redactRest || redactAfterLine) return;
    line += chunk;
    if (line.length <= LINE_LIMIT) return;
    const keep = HEAD + TAIL;
    if (!discarded) {
      const middle = line.slice(keep - 16, -keep + 16);
      discarded =
        !/^[a-z0-9]+$/i.test(middle) ||
        /AKIA|ASIA|AIza|eyJ|bearer|secret|password|token|key/i.test(middle);
    }
    if (discarded) {
      // 破棄後も、前回の末尾にあった秘密の開始位置を切り落とす前に追跡する。
      trackDiscarded(normalize(line));
      line = line.slice(-keep);
      return;
    }
    line = line.slice(0, keep) + line.slice(-keep);
  }

  function flush() {
    const raw = line;
    line = "";
    if (redactRest) return;
    const text = normalize(raw);
    if (discarded) {
      discarded = false;
      if (!redactAfterLine) trackDiscarded(text);
      if (redactAfterLine) redactRest = true;
      if (!quote && !keyLabel) summary.append(`${MASK}\n`);
      return;
    }
    const hide = keyLabel || quote;
    quote = unclosedSecretQuote(text, quote);
    let keyHeader = false;
    for (const match of text.matchAll(/-----(BEGIN|END) ([A-Z ]*PRIVATE KEY(?: BLOCK)?)-----/g)) {
      if (match[1] === "BEGIN") {
        keyLabel ??= match[2];
        keyHeader = true;
      } else if (keyLabel === match[2]) {
        keyLabel = undefined;
      }
    }
    if (hide) return;
    if (quote || keyHeader) {
      summary.append(`${MASK}\n`);
      return;
    }
    const clean = cleanToolOutput(text.replaceAll(privateDir, MASK))
      .replace(/[\p{Cf}\t]/gu, " ")
      .replace(
        /(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|xapp-|AKIA|ASIA|AIza|glpat-|eyJ)[\w./+=-]+/gi,
        MASK,
      );
    summary.append(`${clean}\n`);
  }

  try {
    for await (const chunk of stream.setEncoding("utf8")) {
      const parts = (chunk as string).split("\n");
      for (let i = 0; i < parts.length; i++) {
        if (i) flush();
        append(parts[i] ?? "");
      }
    }
  } catch (error) {
    // 終了猶予を過ぎてパイプを閉じた場合も、受け取った分は同じ規則で伏せる。
    if (!stream.destroyed) throw error;
  }
  if (line || discarded) flush();
  return summary.result();
}
