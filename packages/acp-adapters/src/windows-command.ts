import { readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isUnsafeWindowsPath } from "@anyprojects/contracts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
type Command = { command: string; args: readonly string[]; env?: NodeJS.ProcessEnv };

function file(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function fromBin(prefix: string, bin: string, native: boolean): Command | null {
  if (!bin || isAbsolute(bin) || bin.includes(":")) return null;
  const root = realpathSync(prefix);
  const target = realpathSync(resolve(root, bin.replaceAll("\\", "/")));
  const rel = relative(root, target);
  if (!rel || isAbsolute(rel) || rel.startsWith(`..${sep}`) || !file(target)) return null;
  if (native && /\.exe$/i.test(target)) return { command: target, args: [] };
  if (!/\.[cm]?js$/i.test(target)) return null;
  return { command: process.execPath, args: [target], env: { ELECTRON_RUN_AS_NODE: "1" } };
}

function npmShim(path: string) {
  try {
    if (statSync(path).size > 16384) return null;
    const source = readFileSync(path, "utf8");
    // npm の最終行の node 呼び出しだけを読み、バッチ本体は実行しない。
    const match =
      /(?:^|\r?\n)(?:endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & )?(?:"%_prog%"|node(?:\.exe)?|"%(?:~dp0|dp0%)\\node\.exe")[ \t]+"%(?:~dp0|dp0%)\\(node_modules\\[a-z0-9@._+\\-]+\.[cm]?js)"[ \t]+%\*\s*$/i.exec(
        source,
      );
    if (!match?.[1] || match[1].split("\\").includes("..")) return null;
    if (source.includes('"%_prog%"') && !/SET "_prog=node(?:\.exe)?"/i.test(source)) return null;
    return fromBin(dirname(path), match[1], false);
  } catch {
    return null;
  }
}

export function resolveWindowsCommand(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  root = packageRoot,
): Command | null {
  if (isUnsafeWindowsPath(name) || (!isAbsolute(name) && /[\\/]/.test(name))) return null;
  if (name === "claude-agent-acp" || name === "codex-acp") {
    for (const scope of ["@agentclientprotocol", "@zed-industries"]) {
      try {
        const dir = resolve(root, "node_modules", scope, name);
        const { bin } = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8"));
        const resolved = fromBin(dir, typeof bin === "string" ? bin : bin?.[name], true);
        if (resolved) return resolved;
      } catch {
        /* 未導入なら次の候補へ進む。 */
      }
    }
  }
  const paths = isAbsolute(name)
    ? [name]
    : (env.PATH ?? env.Path ?? "")
        .split(delimiter)
        .map((dir) => dir.replace(/^"|"$/g, ""))
        .filter((dir) => isAbsolute(dir) && !isUnsafeWindowsPath(dir))
        .map((dir) => resolve(dir, name));
  for (const path of paths) {
    for (const candidate of [path, `${path}.exe`, `${path}.com`]) {
      if (/\.(exe|com)$/i.test(candidate) && file(candidate))
        return { command: candidate, args: [] };
    }
  }
  for (const path of paths) {
    const cmd = npmShim(/\.cmd$/i.test(path) ? path : `${path}.cmd`);
    if (cmd) return cmd;
  }
  return null;
}
