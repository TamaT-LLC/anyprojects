import { statSync } from "node:fs";
import { win32 } from "node:path";
import { isUnsafeWindowsPath } from "@anyprojects/contracts";

function absoluteDrivePath(path: string) {
  return /^[a-z]:[\\/]/i.test(path) && !isUnsafeWindowsPath(path, true);
}

export function systemTool(name: "cmd" | "taskkill" | "whoami" | "icacls") {
  const root = process.env.SystemRoot ?? process.env.WINDIR;
  if (!root || !absoluteDrivePath(root)) throw new Error("Windows のシステムルートが不正です");
  return win32.join(root, "System32", `${name}.exe`);
}

function pathValue(env: NodeJS.ProcessEnv) {
  return env.PATH ?? env.Path ?? env.path ?? "";
}

function absoluteDirs(path: string) {
  return path
    .split(";")
    .map((part) => part.replace(/^"|"$/g, ""))
    .filter(absoluteDrivePath);
}

// CreateProcess の暗黙の検索順序を使わない。ドライブ相対や \foo も cwd に依存する。
let cachedGit: { path: string; file: string } | undefined;
export function resolveHostCommand(name: string, env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== "win32" || absoluteDrivePath(name)) return name;
  if (!/^[a-z0-9_.+-]+$/i.test(name)) throw new Error("実行ファイル名が不正です");
  const path = pathValue(env);
  if (name === "git" && cachedGit?.path === path) return cachedGit.file;
  if (name === "git") cachedGit = undefined;
  const suffixes = /\.(exe|com)$/i.test(name) ? [""] : [".exe", ".com"];
  for (const dir of absoluteDirs(path)) {
    for (const suffix of suffixes) {
      const file = win32.join(dir, name + suffix);
      try {
        if (!statSync(file).isFile()) continue;
      } catch {
        continue;
      }
      if (name === "git") cachedGit = { path, file };
      return file;
    }
  }
  throw Object.assign(new Error(`PATH に実行ファイルがありません ${name}`), { code: "ENOENT" });
}

// 子が起動する補助ツールも作業ディレクトリから検索させない。
export function childEnv(env: NodeJS.ProcessEnv) {
  if (process.platform !== "win32") return env;
  const clean: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(env)) {
    if (!/^(PATH|NoDefaultCurrentDirectoryInExePath)$/i.test(key)) clean[key] = env[key];
  }
  clean.PATH = absoluteDirs(pathValue(env)).join(";");
  clean.NoDefaultCurrentDirectoryInExePath = "1";
  return clean;
}
