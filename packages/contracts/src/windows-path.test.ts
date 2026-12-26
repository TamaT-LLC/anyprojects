import { expect, it } from "vitest";
import { parsePermissionEscalationReason } from "./permission-escalation.js";
import { isUnsafeWindowsPath, pathDisplayName } from "./windows-path.js";

it("ドライブの区切りだけを許可し、共有・デバイス・代替ストリーム・末尾の別名を拒否する", () => {
  for (const path of ["C:/repo/ok", "c:\\repo\\foo.ts", "/repo/config", "src/console.ts", "COM10"])
    expect(isUnsafeWindowsPath(path, true)).toBe(false);
  for (const path of [
    "//host/share",
    "\\\\host\\share",
    "\\\\?\\UNC\\server",
    "\\\\.\\pipe",
    "C:.env",
    "C:/repo/.env::$DATA",
    "dir/file.",
    "dir/foo /file",
    "nul.txt",
    "COM1",
    "aux",
    "prn.log",
    "con",
    "CONOUT$",
    "conin$.txt",
    "lpt9.dll",
    "com¹.txt",
  ])
    expect(isUnsafeWindowsPath(path, true)).toBe(true);
});

it("異なる区切りと大文字小文字でもローカルフォルダと親子の接続先を重複と判定する", async () => {
  const { projectRootConflict } = await import("./domain.js");
  expect(
    projectRootConflict(
      { kind: "folder", rootPath: "C:\\Users\\alice" },
      { rootPath: "c:/users/alice/repo" },
    ),
  ).toBeDefined();
});

it("POSIX 名の別名規則はホストまたはパスが Windows の場合だけ適用する", () => {
  for (const name of ["aux.ts", "con.ts", "2026-12-22T09:00:00.log", "end.", "end "]) {
    expect(isUnsafeWindowsPath(`/repo/${name}`, false)).toBe(false);
    expect(isUnsafeWindowsPath(name, true)).toBe(true);
    expect(isUnsafeWindowsPath(`C:/repo/${name}`, false)).toBe(true);
    expect(isUnsafeWindowsPath(`src\\${name}`, false)).toBe(true);
  }
  for (const path of ["//server/share", "\\\\server\\share", "/repo/\0foo"]) {
    expect(isUnsafeWindowsPath(path, false)).toBe(true);
    expect(isUnsafeWindowsPath(path, true)).toBe(true);
  }
});

it("POSIX と Windows のどちらのパスでも、表示名は末尾の名前だけにする", () => {
  for (const [path, name] of [
    ["/Users/a/docs", "docs"],
    ["/Users/a/docs//", "docs"],
    ["C:\\foo\\bar", "bar"],
    ["C:\\foo\\bar\\", "bar"],
    ["C:/foo\\bar baz/", "bar baz"],
    ["\\\\host\\share\\資料", "資料"],
    ["/", undefined],
    ["C:\\", undefined],
    ["C:", undefined],
    ["/a/..", undefined],
    ["/a/b\n", undefined],
  ] as const)
    expect(pathDisplayName(path), path).toBe(name);
});

it("承認理由のフォルダ名は、パスになりうる値だけを捨てる", () => {
  const base = { code: "unassigned_local_folder", folderRepoId: "repo" };
  for (const folderName of ["docs", ".config", "bar baz", "資料"])
    expect(parsePermissionEscalationReason({ ...base, folderName })).toEqual({
      ...base,
      folderName,
    });
  for (const folderName of [
    "/Users/a/docs",
    "docs/",
    "C:\\foo\\bar",
    "C:foo",
    "..",
    "..\\x",
    ".",
    "",
    " ",
    "a\u0000b",
    "a\nb",
    "a\u202eb",
    "a\u061cb",
    "a\u200bb",
    "\ufeffdocs",
    1,
  ])
    expect(parsePermissionEscalationReason({ ...base, folderName }), String(folderName)).toEqual(
      base,
    );
});
