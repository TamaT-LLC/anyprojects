import { execFile } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { isUnsafeWindowsPath } from "@anyprojects/contracts";
import { childEnv, systemTool } from "../runtime/windows-tools.js";

const run = promisify(execFile);
let currentSid: Promise<string> | undefined;

async function readSid() {
  const { stdout } = await run(systemTool("whoami"), ["/user", "/fo", "csv", "/nh"], {
    windowsHide: true,
    env: childEnv(process.env),
  });
  const sid = /,"(S-1-\d+(?:-\d+)+)"\s*$/.exec(stdout)?.[1];
  if (!sid) throw new Error("現在のユーザーの SID を取得できません");
  return sid;
}

async function restrictAcl(dir: string) {
  currentSid ??= readSid().catch((error) => {
    currentSid = undefined;
    throw error;
  });
  const sid = await currentSid;
  await run(
    systemTool("icacls"),
    [
      dir,
      "/inheritance:r",
      "/grant:r",
      "*S-1-5-18:(OI)(CI)F",
      "*S-1-5-32-544:(OI)(CI)F",
      `*${sid}:(OI)(CI)F`,
      "/L",
    ],
    { windowsHide: true, env: childEnv(process.env) },
  );
}

export async function ensureWindowsPrivateDir(
  dir: string,
  options: { readonly checkOnly?: boolean; readonly allowTrustedSymlinkLeaf?: boolean },
): Promise<void> {
  const target = win32.resolve(dir);
  if (
    !/^[a-z]:[\\/]./i.test(target) ||
    isUnsafeWindowsPath(target, true) ||
    [process.env.SystemRoot, process.env.USERPROFILE].some(
      (path) => path && !win32.relative(path, target),
    )
  ) {
    throw new Error(`専用ディレクトリに指定できないパスです ${dir}`);
  }
  let path = win32.parse(target).root;
  for (const part of target.slice(path.length).split(win32.sep)) {
    path = win32.join(path, part);
    const leaf = path === target;
    let created = false;
    const info = await lstat(path, { bigint: true }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" || options.checkOnly) throw error;
      await mkdir(path).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
      created = true;
      return lstat(path, { bigint: true });
    });
    if (info.isSymbolicLink()) {
      if (!leaf || !options.allowTrustedSymlinkLeaf || created)
        throw new Error(`リンクは許可されていません ${path}`);
      const dest = await realpath(path);
      await ensureWindowsPrivateDir(dest, { ...options, allowTrustedSymlinkLeaf: false });
      if ((await realpath(path)) !== dest) throw new Error(`リンク先が変更されました ${path}`);
      return;
    }
    if (!info.isDirectory()) throw new Error(`ディレクトリではありません ${path}`);
    if ((leaf || created) && !options.checkOnly) {
      await restrictAcl(path);
      const after = await lstat(path, { bigint: true });
      if (!after.isDirectory() || info.dev !== after.dev || info.ino !== after.ino)
        throw new Error(`ディレクトリが変更されました ${path}`);
    }
  }
}
