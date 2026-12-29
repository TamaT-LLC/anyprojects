// 複数の操作が使う Node.js API を集約し、隔離解析でも同じ外部依存を重複させない。
export { spawn } from "node:child_process";
export { createHash } from "node:crypto";
export {
  access,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
export { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
