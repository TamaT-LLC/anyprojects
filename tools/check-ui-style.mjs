import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const raw = /(?<![\w])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})\b|\b(?:rgba?|hsla?|oklch)\s*\(/gi;
const utility = /-(?:zinc|slate|gray|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-|\b(?:text|bg|border|p[xytrbl]?|m[xytrbl]?|gap|w|h|min-w|min-h|max-w|max-h|rounded|leading|tracking|font)-\[[^\]]+\]/g;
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
  for (const [i,line] of lines.entries()) {
    if (file !== "tokens.css") for (const match of line.matchAll(raw)) report(i, match[0]);
    if (!css) for (const match of line.matchAll(utility)) report(i, match[0]);
  }
  if (css) {
    for (const query of source.matchAll(/@(media|container)\b[^{;]+/gi)) {
      const allowed = query[1].toLowerCase() === "media" ? ["640px","1060px"] : ["400px","600px","800px"];
      for (const condition of query[0].matchAll(/\([^()]*\bwidth\b[^()]*\)/gi)) {
        for (const number of condition[0].matchAll(/(?:\d*\.)?\d+[\w%]*/g)) {
          if (!allowed.includes(number[0])) report(source.slice(0,query.index+condition.index+number.index).split("\n").length-1,number[0]);
        }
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

if (import.meta.main) {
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
