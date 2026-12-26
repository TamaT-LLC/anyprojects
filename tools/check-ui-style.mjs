import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const raw = /(?<![\w])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})\b|\b(?:rgba?|hsla?|oklch)\s*\(/gi;
const palette = /(?<!--color)-(?:zinc|slate|gray|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-|(?<!--color)-(?:white|black)(?=[/!]|$)/;
const breakpoint = /(?:^|:)@?(?:min|max)-\[[^\]]+\]:/;
const arbitrary = /(?:^|:)!?-?[a-z][\w-]*-(?:[\w-]+\/)?\[[^\]]+\](?![\w/-]*:)/;
const reason = /(?:\/\/|\/\*)\s*ap-ui-ignore:\s*([^*]*)(?:\*\/|$)/;

export function violations(file, source) {
  const css = file.endsWith(".css");
  const lines = source.split("\n");
  const results = [];
  const ignored = lines.map(line => Boolean(line.match(reason)?.[1]?.trim()));
  function report(i, value) {
    if (ignored[i] || (ignored[i-1] && /^\s*(?:\/\/|\/\*|\{\/\*)/.test(lines[i-1]))) return;
    results.push(file + ":" + (i+1) + ": " + value);
  }
  for (const match of source.matchAll(/(?:\bvar)?\(\s*--color-[\w-]+\s*(?=[,)])/gi)) {
    report(source.slice(0, match.index).split("\n").length - 1, match[0].trim());
  }
  for (const [i,line] of lines.entries()) {
    if (file !== "tokens.css") for (const match of line.matchAll(raw)) report(i, match[0]);
    if (!css) for (const token of line.split(/[\s"'\x60]+/)) {
      if (palette.test(token) || breakpoint.test(token) || arbitrary.test(token)) report(i, token);
    }
  }
  if (css) {
    // コメントを空白に置換し、元の行番号を保つ。
    const clean = source.replace(/\/\*[\s\S]*?\*\//g, text => text.replace(/[^\n]/g, " "));
    for (const query of clean.matchAll(/@(media|container)\b[^{;]+/gi)) {
      const container = query[1].toLowerCase() === "container";
      const allowed = container ? ["400px","600px","800px"] : ["640px","1060px"];
      const named = !container || /^@container\s+workspace\s*\(/.test(query[0]);
      const stack = [];
      // 内側の式を先に検査し、外側では式を単一の値として扱う。
      for (const [offset, char] of query[0].split("").entries()) {
        if (char === "(") {
          stack.push({offset, text:""});
        } else if (stack.length && char === ")") {
          const part = stack.pop();
          if (stack.length) stack.at(-1).text += "?";
          const value = part.text.trim();
          if (!/\b(?:width|inline-size)\b/i.test(value)) continue;
          const range = /^(?:(\d+px)\s*([<>]=?)\s*)?(?:width|inline-size)(?:\s*([<>]=?)\s*(\d+px))?$/.exec(value);
          const line = clean.slice(0,query.index+part.offset).split("\n").length-1;
          if (!named || !range || (!range[1] && !range[4]) ||
              (range[2] && range[3] && range[2][0] !== range[3][0])) {
            report(line, query[0].slice(part.offset,offset+1));
            continue;
          }
          for (const threshold of [range[1],range[4]]) {
            if (threshold && !allowed.includes(threshold)) report(line,threshold);
          }
        } else if (stack.length) stack.at(-1).text += char;
      }
    }
  }
  return results;
}

export function check(root, baseline, reset = false) {
  const files = readdirSync(root,{recursive:true,withFileTypes:true})
    .filter(entry=>entry.isFile() && /\.(css|tsx?)$/.test(entry.name))
    .map(entry=>join(entry.parentPath,entry.name).slice(root.length+1).replaceAll("\\","/")).sort();
  const allowedCssFiles = reset ? files.filter(file=>file.endsWith(".css")) : baseline.allowedCssFiles;
  const counts = {};
  const errors = [];
  for (const file of files) {
    if (file.endsWith(".css") && !allowedCssFiles.includes(file)) errors.push(file+":1: CSS ファイルの追加は禁止です");
    const found = violations(file,readFileSync(join(root,file),"utf8"));
    const cap = reset ? found.length : baseline.counts[file] ?? 0;
    if (found.length > cap) errors.push(...found.slice(cap));
    if (found.length && cap) counts[file] = Math.min(found.length,cap);
  }
  return {errors, ledger:{allowedCssFiles, counts}};
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  const path = new URL("./ui-style-baseline.json", import.meta.url);
  const reset = process.argv.includes("--reset-baseline");
  const {errors,ledger} = check("apps/web/src",reset ? null : JSON.parse(readFileSync(path,"utf8")),reset);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else if (reset || process.argv.includes("--write-baseline")) {
    writeFileSync(path,JSON.stringify(ledger,null,2)+"\n");
  }
}
